//! Tantivy 全文检索：CJK 双元（bigram）分词 + 拉丁整词。
//!
//! 中文检索采用 bigram 方案：连续汉字串切为相邻二字窗口（如「查询功能」→
//! 查询 / 询功 / 功能），单词检索用 AND 组合，兼顾召回率与实现简单；
//! 拉丁与数字按连续词切分并小写化。切片增删、启用状态变化即时提交。

use std::collections::HashMap;
use std::path::Path;

use tantivy::collector::TopDocs;
use tantivy::query::{BooleanQuery, BoostQuery, PhraseQuery, Query, TermSetQuery};
use tantivy::schema::{
    Field, IndexRecordOption, Schema, TantivyDocument, TextFieldIndexing, TextOptions, Value as SchemaValue,
};
use tantivy::tokenizer::{Token, TokenStream as TantivyStream, Tokenizer};
use tantivy::{doc, Index, IndexReader, IndexWriter, ReloadPolicy, Term};

use crate::error::AppResult;

pub const TOKENIZER_NAME: &str = "cjk";

/// 索引口径版本：分词规则 / 字段语义变更时递增，启动时按库里切片自动重建
/// （v2：数字字面量 1.4 / V1.0 / UC-05 保留整词；此前被拆成散词）
/// （v3：新增 doc_name / context 字段——文档名恒入索引（G2），上下文卡按
/// `fangcun-kb-contextual` 配置在 on 模式写入；并修复拉丁/数字词吞并后续
/// CJK 的边界缺陷（「2024服务器维保合同」此前是单个整词，双元查询永远
/// 命不中文档名）；旧索引按启用切片自动重建）
/// （v4：新增 folder_path 字段——文件夹路径按全局开关 `fangcun-kb-retrieval`
/// 写入，低权重参与检索；关闭时字段为空，索引口径与 v3 等价）
pub const INDEX_VERSION: &str = "4";

/// 高频词判定阈值：词出现在索引文档中的占比 ≥ 此值时视为「无区分度词」，
/// OR 召回时剔除（求和型 BM25 的高频词累加会淹没稀有词命中）
const DISCRIMINATIVE_DF_RATIO: f32 = 0.3;

/// 字段权重（对齐 eBot FtsConstants 的 `heading^3 / content^1` 口径）——
/// 标题（含章节父链）是高权重信号：命中标题的分段几乎必然比正文顺带
/// 提及的相关；短语轮不走此加权（整串命中本身即最强信号）。
/// 文档名同权（问「某文档里怎么说」时文档名命中是决定性信号）；
/// 上下文卡次权（卡片主题 / 实体是检索信号，但不应压过标题与正文字面命中）；
/// 文件夹路径最低权（问「XX 文件夹里的制度」时提供来源线索，但不应压过正文）
const TITLE_FIELD_BOOST: f32 = 3.0;
const DOC_NAME_FIELD_BOOST: f32 = 3.0;
const CONTEXT_FIELD_BOOST: f32 = 2.0;
const FOLDER_PATH_FIELD_BOOST: f32 = 0.8;
const CONTENT_FIELD_BOOST: f32 = 1.0;

/// 短语匹配前剥离的疑问 / 口语功能词：它们被插在意图片段中间
/// （「不涵盖**哪些**范围」），会把连续信号打断；剥离后
/// 「不涵盖范围」作为整串短语即可精确命中真正回答问题的分段
const PHRASE_STRIP_WORDS: [&str; 20] = [
    "是什么样的", "是什么样", "什么样", "什么是", "是什么", "哪些", "什么", "怎么", "怎样",
    "如何", "为什么", "是不是", "有没有", "能不能", "请问", "帮我", "告诉我", "介绍一下",
    "详细", "展开说说",
];

/// 剥离疑问 / 口语功能词（补空格断口，保留意图片段）
pub fn strip_question_words(text: &str) -> String {
    PHRASE_STRIP_WORDS.iter().fold(text.to_string(), |acc, word| acc.replace(word, " "))
}

/// 词法通道（AND / OR / 区分词）的查询词：先剥疑问 / 口语功能词再分词，与短语
/// 通道、红线覆盖率同一口径——口语化长问题不再把「详细 / 展开说说 / 哪些」等
/// 无区分度 bigram 带进 BM25。剥后没有有效词（纯标点 / 单字查询）时回退原文分词。
fn lexical_terms(query_text: &str) -> Vec<String> {
    let cleaned = strip_question_words(query_text);
    let terms: Vec<String> = tokenize(&cleaned).into_iter().map(|token| token.text).collect();
    if !terms.is_empty() {
        return terms;
    }
    tokenize(query_text).into_iter().map(|token| token.text).collect()
}

/// 从查询中提取「有检索意义的词」：剥疑问词后分词（CJK bigram + 拉丁/数字字面），
/// 过滤单个汉字（噪声太大）与重复 token。用于相关性判定——有效词全部不在文档
/// 里出现即视为无关查询（如「什么是慢阻肺」在权限文档库中无任何命中）。
pub fn meaningful_query_terms(query_text: &str) -> Vec<String> {
    let cleaned = strip_question_words(query_text);
    let mut terms: Vec<String> = Vec::new();
    for token in tokenize(&cleaned) {
        let text = token.text;
        let chars = text.chars().count();
        let keep = chars >= 2 || text.chars().any(|c| c.is_ascii_digit());
        if keep && !terms.iter().any(|existing| existing == &text) {
            terms.push(text);
        }
    }
    terms
}

/// 从查询中提取连续短语片段（剥疑问词后按非文字符断开，保留 ≥2 字的
/// CJK 连续段与拉丁/数字字面）。用于标题强命中判定：
/// 「范围与边界」「记录表单格式」「慢阻肺」整串出现在标题里是决定性相关信号。
pub fn query_phrase_runs(query_text: &str) -> Vec<String> {
    let cleaned = strip_question_words(query_text);
    let mut runs: Vec<String> = Vec::new();
    let mut current = String::new();
    let flush = |current: &mut String, runs: &mut Vec<String>| {
        // 2 字片段也保留：「权限细化 范围 边界」里「范围」「边界」是独立意图片段，
        // 标题包含它们（1.4 范围与边界）就是强相关信号
        if current.chars().count() >= 2 {
            runs.push(current.to_lowercase());
        }
        current.clear();
    };
    for ch in cleaned.chars() {
        if is_cjk(ch) || ch.is_alphanumeric() || ch == '.' || ch == '-' {
            // 仅在字面量连接时允许 . / -：简化处理为：非 alnum 的点划忽略（不并入）
            if ch == '.' || ch == '-' {
                flush(&mut current, &mut runs);
            } else {
                current.push(ch);
            }
        } else {
            flush(&mut current, &mut runs);
        }
    }
    flush(&mut current, &mut runs);
    runs
}


/// 判断 token 是否数字/字母字面量（1.4 / V1.0 / UC-05）：含 ASCII 数字且含 . 或 -
fn is_literal_token(text: &str) -> bool {
    text.contains(['.', '-']) && text.chars().any(|c| c.is_ascii_digit())
}

/// 提取查询中的连续 CJK 短语（bigram token 序列，offset 连续算同一段；
/// ≥2 个 token 即 ≥3 字的连续片段才值得做短语匹配）。
/// 用户输入的连续片段是意图单元：「不涵盖范围」整串连续出现
/// 是决定性信号，能压过求和型 BM25 的高频词累加。
/// 字面 token（1.4 / V1.0 / UC-05）独立成为单 token 短语：强定位信号，
/// 不能因窗口长度小于 2 被丢掉。
fn query_phrases(query_text: &str) -> Vec<Vec<String>> {
    // 疑问功能词剥除时补空格（而非直接删除）：把「不涵盖哪些范围」隔离出
    // 意图片段；剥词后段内仍可能黏连前导虚词（「设计中不涵盖」的「中不」），
    // 因此每段展开为 4→2 个 bigram 的**连续子短语**（长优先、更特异者先试）——
    // 「不涵 涵盖」（即「不涵盖」）这样的短子串足以独中目标分段
    let cleaned = strip_question_words(query_text);
    let mut phrases: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    // 连续性判定：bigram token 的字节区间相互重叠（「不涵」0-6、「涵盖」3-9），
    // 连续 = 下一个 token 从「上一个 token 起点 + 其首字符字节宽」开始
    let mut prev_from: Option<usize> = None;
    let mut prev_first_char_bytes: usize = 0;
    for token in tokenize(&cleaned) {
        if is_literal_token(&token.text) {
            if current.len() >= 2 {
                phrases.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
            phrases.push(vec![token.text.clone()]);
            prev_from = None;
            prev_first_char_bytes = 0;
            continue;
        }
        let contiguous =
            prev_from == Some(token.offset_from.saturating_sub(prev_first_char_bytes));
        if !contiguous && !current.is_empty() {
            if current.len() >= 2 {
                phrases.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
        current.push(token.text.clone());
        prev_from = Some(token.offset_from);
        prev_first_char_bytes = token
            .text
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(0);
    }
    if current.len() >= 2 {
        phrases.push(current);
    }
    // 连续段 → 连续子短语（bigram 个数 4→3→2，即 5→4→3 字窗口），长优先；
    // 总量钳制防超长问题展开爆炸
    let mut expanded: Vec<Vec<String>> = Vec::new();
    for segment in &phrases {
        if segment.len() == 1 {
            expanded.push(segment.clone());
            continue;
        }
        let len = segment.len();
        for size in (2..=4).rev() {
            if len < size {
                continue;
            }
            for start in 0..=(len - size) {
                expanded.push(segment[start..start + size].to_vec());
            }
        }
    }
    expanded.truncate(48);
    expanded
}

/* ============ CJK 双元分词器 ============ */

fn is_cjk(c: char) -> bool {
    matches!(c as u32,
        0x4E00..=0x9FFF      // CJK 统一表意
        | 0x3400..=0x4DBF    // 扩展 A
        | 0xF900..=0xFAFF    // 兼容表意
        | 0x3040..=0x30FF    // 平假名 / 片假名
        | 0xAC00..=0xD7AF    // 谚文
    )
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric()
}

/// 把文本切分为 token 序列（索引与查询共用同一实现）
pub fn tokenize(text: &str) -> Vec<Token> {
    let mut tokens: Vec<Token> = Vec::new();
    let mut position = 0usize;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut index = 0usize;
    while index < chars.len() {
        let (start, c) = chars[index];
        if is_cjk(c) {
            // 收集连续 CJK 串（保留各字符的字节起点，供 token 标注实际区间）
            let mut end = start;
            let run: Vec<(usize, char)> = std::iter::from_fn(|| {
                chars.get(index).map(|&(offset, ch)| {
                    index += 1;
                    end = offset + ch.len_utf8();
                    (offset, ch)
                })
            })
            .take_while(|&(_, ch)| is_cjk(ch))
            .collect();
            if run.len() == 1 {
                let (byte_start, ch) = run[0];
                tokens.push(Token {
                    offset_from: byte_start,
                    offset_to: end,
                    position,
                    text: ch.to_string(),
                    position_length: 1,
                });
                position += 1;
            } else {
                // 相邻二字窗口（offset 对应各窗口的真实字节区间——
                // 此前误写整个 run 的首尾，短语连续性等 offset 消费方全部失效）
                for pair_index in 0..run.len() - 1 {
                    let (byte_start, first) = run[pair_index];
                    let (next_byte, second) = run[pair_index + 1];
                    let pair: String = [first, second].iter().collect();
                    tokens.push(Token {
                        offset_from: byte_start,
                        offset_to: next_byte + second.len_utf8(),
                        position,
                        text: pair,
                        position_length: 1,
                    });
                    position += 1;
                }
            }
        } else if is_word(c) {
            // 连续拉丁 / 数字整词（小写化）；数字字面量（1.4 / V1.0 / UC-05）
            // 保留 . 或 - 连接为整词——否则「1.4 节」被拆成 1、4 散词，
            // 既无法在标题「1.4 范围与边界」中定位，也让短语信号消失。
            // CJK 必须终结拉丁词：is_word 对汉字也为真，不显式断开时
            // 「2024服务器维保合同」会被吞成单个整词，双元查询永远命不中
            let run_start = start;
            let mut end = start;
            let mut word = String::new();
            while index < chars.len() {
                let (offset, ch) = chars[index];
                if is_word(ch) && !is_cjk(ch) {
                    end = offset + ch.len_utf8();
                    word.push(ch);
                    index += 1;
                } else {
                    let prev_alnum = word.chars().last().is_some_and(|p| p.is_ascii_alphanumeric());
                    let next = chars.get(index + 1).copied();
                    let next_alnum = next.is_some_and(|(_, n)| n.is_ascii_alphanumeric());
                    let digit_side = word.chars().last().is_some_and(|p| p.is_ascii_digit())
                        || next.is_some_and(|(_, n)| n.is_ascii_digit());
                    if (ch == '.' || ch == '-') && prev_alnum && next_alnum && digit_side {
                        // 字面连接符：两侧为 ASCII 词字符且至少一侧是数字
                        //（1.4 / V1.0 / UC-05），把编号保留为整词
                        end = offset + ch.len_utf8();
                        word.push(ch);
                        index += 1;
                    } else {
                        break;
                    }
                }
            }
            tokens.push(Token {
                offset_from: run_start,
                offset_to: end,
                position,
                text: word.to_lowercase(),
                position_length: 1,
            });
            position += 1;
        } else {
            index += 1;
        }
    }
    tokens
}

/// tantivy Tokenizer 实现（索引期；查询期直接调用 tokenize）
#[derive(Clone)]
pub struct CjkTokenizer;

pub struct CjkTokenStream {
    tokens: std::vec::IntoIter<Token>,
    token: Token,
}

impl TantivyStream for CjkTokenStream {
    fn advance(&mut self) -> bool {
        match self.tokens.next() {
            Some(token) => {
                self.token = token;
                true
            }
            None => false,
        }
    }

    fn token(&self) -> &Token {
        &self.token
    }

    fn token_mut(&mut self) -> &mut Token {
        &mut self.token
    }
}

impl Tokenizer for CjkTokenizer {
    type TokenStream<'a> = CjkTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        CjkTokenStream {
            tokens: tokenize(text).into_iter(),
            token: Token::default(),
        }
    }
}

/* ============ 索引封装 ============ */

pub struct FtsDoc {
    pub chunk_id: String,
    pub doc_id: String,
    pub title: String,
    pub content: String,
    /// 文档名（doc_nodes.name）：来源信息参与检索（G2）——问「某文档里怎么说」
    /// 不再依赖正文碰巧出现文档名
    pub doc_name: String,
    /// 文件夹路径（自根向下，` / ` 连接；根目录 / 开关关闭时为空串）。
    /// 低权重参与检索与短语命中放行，为空时对查询无影响
    pub folder_path: String,
    /// 上下文卡（所属分段的 context_text；未启用 / 未生成为空串）
    pub context: String,
}

pub struct FtsIndex {
    /// Index 持有 tokenizer 注册表与 directory；reader/writer 借用其配置
    #[allow(dead_code)]
    index: Index,
    writer: IndexWriter,
    reader: IndexReader,
    chunk_id_field: Field,
    doc_id_field: Field,
    title_field: Field,
    content_field: Field,
    doc_name_field: Field,
    folder_path_field: Field,
    context_field: Field,
    /// 打开时发现磁盘索引 schema 与当前代码不一致，已删除并重建为空索引。
    /// 调用方（`kb::ensure_index_version`）据此强制回填，避免 kv 版本号恰好
    /// 相同但字段结构已变时留下空索引。
    recreated: bool,
}

impl FtsIndex {
    /// 打开（不存在则创建）索引目录
    pub fn open(dir: &Path) -> AppResult<FtsIndex> {
        let mut schema_builder = Schema::builder();
        let chunk_id_field = schema_builder.add_text_field(
            "chunk_id",
            TextOptions::default()
                .set_stored()
                .set_indexing_options(
                    TextFieldIndexing::default()
                        .set_tokenizer("raw")
                        .set_index_option(IndexRecordOption::Basic),
                ),
        );
        let doc_id_field = schema_builder.add_text_field(
            "doc_id",
            TextOptions::default()
                .set_stored()
                .set_indexing_options(
                    TextFieldIndexing::default()
                        .set_tokenizer("raw")
                        .set_index_option(IndexRecordOption::Basic),
                ),
        );
        let cjk_options = TextOptions::default()
            .set_stored()
            .set_indexing_options(
                TextFieldIndexing::default()
                    .set_tokenizer(TOKENIZER_NAME)
                    .set_index_option(IndexRecordOption::WithFreqsAndPositions),
            );
        let title_field = schema_builder.add_text_field("title", cjk_options.clone());
        let doc_name_field = schema_builder.add_text_field("doc_name", cjk_options.clone());
        let folder_path_field = schema_builder.add_text_field("folder_path", cjk_options.clone());
        let context_field = schema_builder.add_text_field("context", cjk_options.clone());
        let content_field = schema_builder.add_text_field("content", cjk_options);
        let schema = schema_builder.build();

        let empty = dir.read_dir()?.next().is_none();
        let (index, recreated) = if empty {
            (Index::create_in_dir(dir, schema.clone())?, false)
        } else {
            let existing = Index::open_in_dir(dir)?;
            if existing.schema() == schema {
                (existing, false)
            } else {
                // tantivy 的 Field 句柄是 schema 中的位置索引：继续用旧索引 +
                // 新代码的字段句柄会在写入线程越界 panic（新增字段即触发）。
                // 索引是派生数据，直接删目录按新 schema 重建，文档由
                // ensure_index_version 全量回填。
                eprintln!("[fts] 索引 schema 与当前版本不一致，重建索引目录");
                drop(existing);
                std::fs::remove_dir_all(dir)?;
                std::fs::create_dir_all(dir)?;
                (Index::create_in_dir(dir, schema.clone())?, true)
            }
        };
        index.tokenizers().register(TOKENIZER_NAME, CjkTokenizer);
        let writer = index.writer(15_000_000)?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        Ok(FtsIndex {
            index,
            writer,
            reader,
            chunk_id_field,
            doc_id_field,
            title_field,
            content_field,
            doc_name_field,
            folder_path_field,
            context_field,
            recreated,
        })
    }

    /// 本次打开是否因 schema 不一致重建了索引目录（需要全量回填）。
    pub fn was_recreated(&self) -> bool {
        self.recreated
    }

    fn make_doc(&self, item: &FtsDoc) -> TantivyDocument {
        doc!(
            self.chunk_id_field => item.chunk_id.as_str(),
            self.doc_id_field => item.doc_id.as_str(),
            self.title_field => item.title.as_str(),
            self.doc_name_field => item.doc_name.as_str(),
            self.folder_path_field => item.folder_path.as_str(),
            self.context_field => item.context.as_str(),
            self.content_field => item.content.as_str(),
        )
    }

    /// 增量写入（先删后加，保证幂等）并提交
    pub fn upsert_chunks(&mut self, items: &[FtsDoc]) -> AppResult<()> {
        for item in items {
            let term = Term::from_field_text(self.chunk_id_field, &item.chunk_id);
            self.writer.delete_term(term);
            self.writer.add_document(self.make_doc(item))?;
        }
        self.writer.commit()?;
        self.reader.reload()?;
        Ok(())
    }

    /// 删除切片并提交
    pub fn delete_chunks(&mut self, chunk_ids: &[String]) -> AppResult<()> {
        if chunk_ids.is_empty() {
            return Ok(());
        }
        for id in chunk_ids {
            let term = Term::from_field_text(self.chunk_id_field, id);
            self.writer.delete_term(term);
        }
        self.writer.commit()?;
        self.reader.reload()?;
        Ok(())
    }

    /// 清空并重建全部条目
    pub fn rebuild_all(&mut self, items: &[FtsDoc]) -> AppResult<()> {
        self.writer.delete_all_documents()?;
        self.writer.commit()?;
        for item in items {
            self.writer.add_document(self.make_doc(item))?;
        }
        self.writer.commit()?;
        self.reader.reload()?;
        Ok(())
    }

    /// 检索：查询词 ∧ 切片白名单，按 BM25 取前 top_k 条。
    /// 递进（词间关系从紧到宽）：
    /// ① AND 全词——短查询精准共现（但**不独占候选池**：唯一命中往往是封面 /
    ///    目录等泛段落，仍并入后续候选）；
    /// ② 短语命中集合——整串连续出现（顺序敏感）是最强排序信号，置顶返回；
    /// ③ **OR 区分词**：剔除文档频率过高（≥30% 索引文档）的词再 OR——
    ///    求和型 BM25 里「权限 / 范围 / 设计」这类高频词多词命中会累加反超稀有词，
    ///    把真正的目标挤出前列（如「不涵盖」所在段被「权限+范围+设计」齐全的
    ///    泛描述段淹没）；高频词无区分度，剔除后稀有词（不涵 / 涵盖…）决定排名；
    ///    全被剔 / 空 → OR 全词兜底。
    /// 返回 (chunk_id, score) 按得分降序。
    pub fn search(
        &self,
        query_text: &str,
        allowlist: &[String],
        top_k: usize,
    ) -> AppResult<Vec<(String, f32)>> {
        if allowlist.is_empty() {
            return Ok(Vec::new());
        }
        let terms = lexical_terms(query_text);
        if terms.is_empty() {
            return Ok(Vec::new());
        }

        // ① AND 全词——全词共现是最精准的候选集；但**不再命中即返回**：
        //    长查询的 AND 命中可能只是封面 / 目录等泛段落（如问「权限细化 范围与边界」
        //    时封面目录命中全部词），直接返回会把标题短语命中的真正目标段
        //    （1.4.1 / 1.4.2 / 1.4.3）挡在候选之外。AND 命中作为跟随池，
        //    仍与短语置顶结果合并后截断。
        let and_hits = self.search_with(tantivy::query::Occur::Must, &terms, allowlist, top_k)?;
        if terms.len() == 1 {
            return Ok(and_hits);
        }

        // ② 短语命中集合：整串连续出现（顺序敏感）是最强排序信号——但它是
        //    **置顶信号而非过滤器**：短语独中时只返回短语会把词法候选全部丢掉
        //    （上下文注入从 5 条缩成 1 条），必须保留词法候选池跟随其后
        let mut phrase_hits: HashMap<String, f32> = HashMap::new();
        for phrase in query_phrases(query_text) {
            for (chunk_id, score) in self.search_phrase(&phrase, allowlist, top_k)? {
                phrase_hits.entry(chunk_id).or_insert(score);
            }
        }

        // ③ AND 命中不能独占候选池：唯一命中往往是封面 / 目录等泛段落，必须
        //    并区分词协调池，让标题短语与稀有词命中的目标段（1.4.1 / 1.4.2 / 1.4.3）
        //    进入候选；AND 落空时仍走区分词协调，全被剔时回退 OR 全词
        let mut pool = and_hits;
        if pool.len() < top_k {
            let discriminative = self.discriminative_terms(&terms);
            let extra = if !discriminative.is_empty() {
                self.search_coordinated(&discriminative, allowlist, top_k)?
            } else {
                Vec::new()
            };
            let extra = if extra.is_empty() {
                self.search_with(tantivy::query::Occur::Should, &terms, allowlist, top_k)?
            } else {
                extra
            };
            for (chunk_id, score) in extra {
                if !pool.iter().any(|(id, _)| id == &chunk_id) {
                    pool.push((chunk_id, score));
                }
            }
        }
        if pool.is_empty() {
            pool = self.search_with(tantivy::query::Occur::Should, &terms, allowlist, top_k)?;
        }

        // ④ 合并：短语命中置顶（按短语 BM25），词法候选池跟随（去重后截断）
        if phrase_hits.is_empty() {
            return Ok(pool);
        }
        let mut followers: Vec<(String, f32)> = Vec::new();
        for (chunk_id, score) in pool {
            if !phrase_hits.contains_key(&chunk_id) {
                followers.push((chunk_id, score));
            }
        }
        let mut ranked: Vec<(String, f32)> = phrase_hits.into_iter().collect();
        ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        ranked.extend(followers);
        ranked.truncate(top_k);
        Ok(ranked)
    }

    /// 区分词协调检索：OR 拿候选池，再按「命中区分词个数」优先、BM25 次之重排。
    /// 多词查询下，命中更多稀有词的文档才是目标——求和型 BM25 会被少数文档的
    /// 多词高频命中淹没（coord 因子：经典检索的相关性协调，对 bigram 尤其有效）
    fn search_coordinated(
        &self,
        terms: &[String],
        allowlist: &[String],
        top_k: usize,
    ) -> AppResult<Vec<(String, f32)>> {
        let pool_size = top_k.saturating_mul(2).max(top_k + 4);
        let pool = self.search_with(tantivy::query::Occur::Should, terms, allowlist, pool_size)?;
        if pool.len() <= 1 || terms.len() <= 1 {
            return Ok(pool);
        }
        // 逐区分词取命中集合（区分词数量有限、单查询开销极小）
        let mut coord: HashMap<String, usize> = HashMap::new();
        for term in terms {
            for (chunk_id, _) in self.search_with(
                tantivy::query::Occur::Should,
                std::slice::from_ref(term),
                allowlist,
                pool_size,
            )? {
                *coord.entry(chunk_id).or_insert(0) += 1;
            }
        }
        let mut ranked = pool;
        ranked.sort_by(|a, b| {
            let coord_a = coord.get(&a.0).copied().unwrap_or(0);
            let coord_b = coord.get(&b.0).copied().unwrap_or(0);
            coord_b
                .cmp(&coord_a)
                .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
        });
        ranked.truncate(top_k);
        Ok(ranked)
    }

    /// 剔除文档频率过高（≥ DISCRIMINATIVE_DF_RATIO × 索引文档数）的查询词，
    /// 返回保留的「区分词」；全部被剔时返回空（调用方回退全词）。
    /// df 统计覆盖标题 + 文档名 + 上下文卡 + 内容：只在标题 / 文档名出现的词
    /// （如章节编号 1.4、父链「边界」、文档主题词）同样具有区分度，
    /// 不能因 content df 为 0 就被当成稀有词（其实应算高价值词）
    fn discriminative_terms(&self, terms: &[String]) -> Vec<String> {
        let searcher = self.reader.searcher();
        let total = searcher.num_docs().max(1) as f32;
        terms
            .iter()
            .filter(|term| {
                let field_df = |field: Field| -> f32 {
                    searcher
                        .doc_freq(&Term::from_field_text(field, term))
                        .unwrap_or(0) as f32
                };
                let df = (field_df(self.title_field)
                    + field_df(self.doc_name_field)
                    + field_df(self.folder_path_field)
                    + field_df(self.context_field)
                    + field_df(self.content_field))
                .min(total);
                df / total < DISCRIMINATIVE_DF_RATIO
            })
            .cloned()
            .collect()
    }

    /// 短语查询（标题 ^3 + 文档名 ^3 + 文件夹路径低权 + 内容；均带位置索引）：
    /// 短语词序连续出现才命中，∧ 切片白名单，按 BM25 取前 top_k 条。
    /// 标题字段必须参与：章节路径标题里的「不涵盖范围 / 1.4 范围与边界」
    /// 若只查内容永远短语不中；文档名同样参与（问「XX报告里关于YY的部分」
    /// 时「XX报告」整串命中文档名是决定性信号）；文件夹路径只在开关打开时
    /// 有值，作为「XX 文件夹里的制度」这类问题的来源线索低权参与
    fn search_phrase(
        &self,
        phrase: &[String],
        allowlist: &[String],
        top_k: usize,
    ) -> AppResult<Vec<(String, f32)>> {
        // 单 token 短语（字面量 1.4 / V1.0）：PhraseQuery 要求 ≥2 个 term，
        // 退化为字段加权的单 term 精确查询（见 search_with）
        if phrase.len() == 1 {
            return self.search_with(
                tantivy::query::Occur::Must,
                phrase,
                allowlist,
                top_k,
            );
        }
        let title_terms: Vec<Term> = phrase
            .iter()
            .map(|term| Term::from_field_text(self.title_field, term))
            .collect();
        let doc_name_terms: Vec<Term> = phrase
            .iter()
            .map(|term| Term::from_field_text(self.doc_name_field, term))
            .collect();
        let folder_path_terms: Vec<Term> = phrase
            .iter()
            .map(|term| Term::from_field_text(self.folder_path_field, term))
            .collect();
        let content_terms: Vec<Term> = phrase
            .iter()
            .map(|term| Term::from_field_text(self.content_field, term))
            .collect();
        let text_query = BooleanQuery::new(vec![
            (
                tantivy::query::Occur::Should,
                Box::new(BoostQuery::new(
                    Box::new(PhraseQuery::new(title_terms)) as Box<dyn Query>,
                    TITLE_FIELD_BOOST,
                )) as Box<dyn Query>,
            ),
            (
                tantivy::query::Occur::Should,
                Box::new(BoostQuery::new(
                    Box::new(PhraseQuery::new(doc_name_terms)) as Box<dyn Query>,
                    DOC_NAME_FIELD_BOOST,
                )) as Box<dyn Query>,
            ),
            (
                tantivy::query::Occur::Should,
                Box::new(BoostQuery::new(
                    Box::new(PhraseQuery::new(folder_path_terms)) as Box<dyn Query>,
                    FOLDER_PATH_FIELD_BOOST,
                )) as Box<dyn Query>,
            ),
            (
                tantivy::query::Occur::Should,
                Box::new(PhraseQuery::new(content_terms)) as Box<dyn Query>,
            ),
        ]);
        let allow_terms: Vec<Term> = allowlist
            .iter()
            .map(|id| Term::from_field_text(self.chunk_id_field, id))
            .collect();
        let combined = BooleanQuery::new(vec![
            (tantivy::query::Occur::Must, Box::new(text_query) as Box<dyn Query>),
            (
                tantivy::query::Occur::Must,
                Box::new(TermSetQuery::new(allow_terms)) as Box<dyn Query>,
            ),
        ]);
        let searcher = self.reader.searcher();
        let top_docs = searcher.search(&combined, &TopDocs::with_limit(top_k).order_by_score())?;
        let mut hits = Vec::with_capacity(top_docs.len());
        for (score, address) in top_docs {
            let doc: tantivy::TantivyDocument = searcher.doc(address)?;
            let chunk_id = doc
                .get_first(self.chunk_id_field)
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            hits.push((chunk_id, score));
        }
        Ok(hits)
    }

    /// 以给定词间关系（Must = AND / Should = OR）执行一次查询
    fn search_with(
        &self,
        occur: tantivy::query::Occur,
        terms: &[String],
        allowlist: &[String],
        top_k: usize,
    ) -> AppResult<Vec<(String, f32)>> {
        // 每个词 = 「标题 ∨ 文档名 ∨ 上下文卡 ∨ 内容」的子布尔查询
        //（字段加权：标题^3 / 文档名^3 / 上下文卡^2 / 内容^1——标题 / 文档名命中
        // 是高权重信号，卡片主题与实体是中权检索信号）；词间按 occur 组合。
        // 空字段（未启用卡片 / 旧数据）不影响查询：对应 term 索引为空自然不命中。
        let mut text_clauses: Vec<(tantivy::query::Occur, Box<dyn Query>)> = Vec::new();
        for term in terms {
            let field_clause = |field: Field, boost: f32| -> Box<dyn Query> {
                Box::new(BoostQuery::new(
                    Box::new(tantivy::query::TermQuery::new(
                        Term::from_field_text(field, term),
                        IndexRecordOption::WithFreqsAndPositions,
                    )) as Box<dyn Query>,
                    boost,
                )) as Box<dyn Query>
            };
            text_clauses.push((
                occur,
                Box::new(BooleanQuery::new(vec![
                    (tantivy::query::Occur::Should, field_clause(self.title_field, TITLE_FIELD_BOOST)),
                    (tantivy::query::Occur::Should, field_clause(self.doc_name_field, DOC_NAME_FIELD_BOOST)),
                    (tantivy::query::Occur::Should, field_clause(self.folder_path_field, FOLDER_PATH_FIELD_BOOST)),
                    (tantivy::query::Occur::Should, field_clause(self.context_field, CONTEXT_FIELD_BOOST)),
                    (tantivy::query::Occur::Should, field_clause(self.content_field, CONTENT_FIELD_BOOST)),
                ])),
            ));
        }
        let text_query = BooleanQuery::new(text_clauses);

        // 切片白名单过滤（TermSetQuery：命中任意一个 term 即可）
        let allow_terms: Vec<Term> = allowlist
            .iter()
            .map(|id| Term::from_field_text(self.chunk_id_field, id))
            .collect();
        let allow_query = TermSetQuery::new(allow_terms);

        let combined = BooleanQuery::new(vec![
            (tantivy::query::Occur::Must, Box::new(text_query) as Box<dyn Query>),
            (tantivy::query::Occur::Must, Box::new(allow_query) as Box<dyn Query>),
        ]);

        let searcher = self.reader.searcher();
        let top_docs =
            searcher.search(&combined, &TopDocs::with_limit(top_k).order_by_score())?;
        let mut hits = Vec::with_capacity(top_docs.len());
        for (score, address) in top_docs {
            let doc: tantivy::TantivyDocument = searcher.doc(address)?;
            let chunk_id = doc
                .get_first(self.chunk_id_field)
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            hits.push((chunk_id, score));
        }
        Ok(hits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_cjk_bigram_and_latin_words() {
        let texts: Vec<String> = tokenize("方寸阁知识检索 Tantivy 引擎")
            .into_iter()
            .map(|token| token.text)
            .collect();
        // 连续汉字切二元
        assert!(texts.contains(&"方寸".to_string()));
        assert!(texts.contains(&"寸阁".to_string()));
        assert!(texts.contains(&"知识".to_string()));
        assert!(texts.contains(&"检索".to_string()));
        // 拉丁整词并小写化
        assert!(texts.contains(&"tantivy".to_string()));
        // 单字汉字独立成词
        let single: Vec<String> = tokenize("查").into_iter().map(|t| t.text).collect();
        assert_eq!(single, vec!["查".to_string()]);
        // 数字 / 字母字面量整词（1.4 / V1.0 / UC-05），不拆成散词
        let literal: Vec<String> = tokenize("见 1.4 范围与 V1.0 和 UC-05 节")
            .into_iter()
            .map(|t| t.text)
            .collect();
        assert!(literal.contains(&"1.4".to_string()), "{literal:?}");
        assert!(literal.contains(&"v1.0".to_string()), "{literal:?}");
        assert!(literal.contains(&"uc-05".to_string()), "{literal:?}");
        assert!(!literal.contains(&"1".to_string()), "{literal:?}");
        assert!(!literal.contains(&"4".to_string()), "{literal:?}");
        // 普通句号 / 连字符不误粘连
        let prose: Vec<String> = tokenize("第一句.第二句 A-B")
            .into_iter()
            .map(|t| t.text)
            .collect();
        assert!(!prose.contains(&"第一句.第二句".to_string()), "{prose:?}");
        assert!(!prose.iter().any(|t| t.contains("一句.第")), "中文侧不能粘句号，{prose:?}");
    }

    #[test]
    fn search_matches_all_terms_and_respects_allowlist() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[
                FtsDoc {
                    chunk_id: "c1".into(),
                    doc_id: "d1".into(),
                    title: "产品白皮书".into(),
                    content: "方寸阁支持知识检索与向量化入库".into(),
                    doc_name: "产品白皮书.pdf".into(),
                    folder_path: String::new(),
                    context: String::new(),
                },
                FtsDoc {
                    chunk_id: "c2".into(),
                    doc_id: "d2".into(),
                    title: "研发流程".into(),
                    content: "主干分支保护与评审要点".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
            ])
            .unwrap();

        // 「知识检索」→ bigram 知识/识检/检索 全部命中 c1
        let hits = index
            .search("知识检索", &["c1".to_string(), "c2".to_string()], 5)
            .unwrap();
        assert_eq!(hits.first().map(|hit| hit.0.as_str()), Some("c1"));

        // 白名单排除 c1 后不应命中
        let hits = index.search("知识检索", &["c2".to_string()], 5).unwrap();
        assert!(hits.iter().all(|hit| hit.0 != "c1"));

        // 删除后不再命中
        index.delete_chunks(&["c1".to_string()]).unwrap();
        let hits = index
            .search("知识检索", &["c1".to_string(), "c2".to_string()], 5)
            .unwrap();
        assert!(hits.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 旧 schema（4 字段，无 doc_name / context）留下的索引目录必须自动重建：
    /// 继续沿用旧索引 + 新字段句柄会在 tantivy 写入线程越界 panic。
    #[test]
    fn reopens_legacy_schema_by_rebuilding_index() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-schema-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let raw = TextOptions::default().set_stored().set_indexing_options(
                TextFieldIndexing::default()
                    .set_tokenizer("raw")
                    .set_index_option(IndexRecordOption::Basic),
            );
            let cjk = TextOptions::default().set_stored().set_indexing_options(
                TextFieldIndexing::default()
                    .set_tokenizer(TOKENIZER_NAME)
                    .set_index_option(IndexRecordOption::WithFreqsAndPositions),
            );
            let mut builder = Schema::builder();
            builder.add_text_field("chunk_id", raw.clone());
            builder.add_text_field("doc_id", raw);
            builder.add_text_field("title", cjk.clone());
            builder.add_text_field("content", cjk);
            let legacy = Index::create_in_dir(&dir, builder.build()).unwrap();
            legacy.writer::<TantivyDocument>(15_000_000).unwrap().commit().unwrap();
        }

        let mut index = FtsIndex::open(&dir).unwrap();
        assert!(index.was_recreated());
        index
            .upsert_chunks(&[FtsDoc {
                chunk_id: "c1".into(),
                doc_id: "d1".into(),
                title: "产品白皮书".into(),
                content: "方寸阁支持知识检索".into(),
                doc_name: "产品白皮书.pdf".into(),
                folder_path: String::new(),
                context: String::new(),
            }])
            .unwrap();
        let hits = index.search("知识检索", &["c1".to_string()], 5).unwrap();
        assert_eq!(hits.first().map(|hit| hit.0.as_str()), Some("c1"));

        // 结构一致时再次打开不重建
        drop(index);
        let reopened = FtsIndex::open(&dir).unwrap();
        assert!(!reopened.was_recreated());
        drop(reopened);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_query_falls_back_to_or_when_and_misses() {
        // 整句提问分词后 AND 必然落空（“节点有哪”等 bigram 不在库文中），
        // 回退 OR 后由稀有词（报销/流程）主导 BM25 召回正确切片
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-or-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[
                FtsDoc {
                    chunk_id: "c1".into(),
                    doc_id: "d1".into(),
                    title: "报销制度".into(),
                    content: "员工提交报销单需附发票原件".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
                FtsDoc {
                    chunk_id: "c2".into(),
                    doc_id: "d2".into(),
                    title: "会议纪要".into(),
                    content: "周三讨论了季度目标与人员安排".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
            ])
            .unwrap();

        let allow = vec!["c1".to_string(), "c2".to_string()];
        let hits = index
            .search("报销流程的审批节点都有哪些要求", &allow, 5)
            .unwrap();
        assert!(!hits.is_empty(), "AND 零命中时应回退 OR 召回");
        assert_eq!(hits[0].0, "c1", "报销词主导的切片应排最前");

        // 精确短查询仍走 AND：多词共现约束保持不变
        let hits = index.search("报销发票", &allow, 5).unwrap();
        assert!(hits.iter().all(|hit| hit.0 == "c1"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn negation_coverage_query_recalls_target_chunk() {
        // 复现《权限细化设计文档》真实形态：整篇大量分段都含「权限 / 范围 /
        // 设计 / 涵盖」等高频词（如「重构范围涵盖的五个子功能」），目标内容只在
        // 一个子切片里写明「不涵盖范围」。求和型 OR 下高频词多段累加会把目标
        // 挤出前列——区分词剔除后「不涵」等稀有词必须把目标顶到第一
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-neg-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        let docs = [
            ("c1", "重构范围", "本次细化的范围涵盖五个子功能：权限设计、管理组管理、菜单管理、权限管理、权限设置。"),
            ("c2", "角色授权", "系统内置管理员、审批人、普通员工三类角色，权限按角色分配到菜单与按钮。"),
            ("c3", "服务端兜底", "权限判定全部在服务端完成，前端菜单与按钮仅做展示控制。本设计不涵盖范围：数据导出权限、外部系统对接权限，由专项规范另行约束。"),
            ("c4", "审批权限", "审批权限按单据金额分级，超过阈值需要上级审批人复核。"),
            ("c5", "权限变更", "权限变更需要提交申请单，由管理员审批后生效。"),
            ("c6", "数据权限", "数据权限按部门隔离，跨部门查询需要申请开通。"),
            ("c7", "登录权限", "登录权限统一由单点登录系统控制。"),
            ("c8", "接口权限", "接口权限通过网关鉴权，未授权调用一律拒绝。"),
            ("c9", "菜单权限", "菜单权限按角色渲染，前端不持有任何判定逻辑。"),
            ("c10", "设计原则", "设计原则：判定集中在服务端，设计上避免前端旁路，范围上以本设计文档为准。"),
        ];
        let fts_docs: Vec<FtsDoc> = docs
            .iter()
            .map(|(id, title, content)| FtsDoc {
                chunk_id: (*id).into(),
                doc_id: "d1".into(),
                title: (*title).into(),
                content: (*content).into(),
                doc_name: String::new(),
                folder_path: String::new(),
                context: String::new(),
            })
            .collect();
        index.upsert_chunks(&fts_docs).unwrap();
        let allow: Vec<String> = docs.iter().map(|(id, _, _)| (*id).to_string()).collect();

        // flow 实际生成的关键词串形态（retrieval_query 输出）
        let hits = index.search("不涵盖哪些范围 权限细化设计", &allow, 5).unwrap();
        assert!(!hits.is_empty(), "应召回候选");
        assert_eq!(hits[0].0, "c3", "含「不涵盖范围」的子切片应排第一，实际 {:?}", hits);

        // 整句原文形态
        let hits = index.search("权限细化设计中不涵盖哪些范围", &allow, 5).unwrap();
        assert_eq!(hits[0].0, "c3", "整句查询同样应命中目标子切片，实际 {:?}", hits);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn phrase_extraction_and_match() {
        // 整句形态：剥「哪些」后「设计中不涵盖」黏连，子短语展开必须产出
        // 「不涵 涵盖」（=「不涵盖」）短子串并命中目标切片
        let phrases = query_phrases("权限细化设计中不涵盖哪些范围");
        assert!(
            phrases.contains(&vec!["不涵".to_string(), "涵盖".to_string()]),
            "应展开出「不涵盖」子短语，实际 {phrases:?}"
        );
        assert!(
            phrases
                .iter()
                .any(|p| p == &vec!["权限".to_string(), "限细".to_string(), "细化".to_string(), "化设".to_string()]),
            "应展开出 4-gram 长短语（长优先）"
        );
        // 关键词串形态：「哪些」剥除补空格后「不涵盖」与「范围」分段，
        // 「不涵盖」以 2 个 bigram 成短语（整串 4-gram 此时不存在）
        let phrases = query_phrases("不涵盖哪些范围 权限细化设计");
        assert!(
            phrases.contains(&vec!["不涵".to_string(), "涵盖".to_string()]),
            "应展开出「不涵盖」短语，实际 {phrases:?}"
        );

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-phrase-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[FtsDoc {
                chunk_id: "c3".into(),
                doc_id: "d1".into(),
                title: "服务端兜底".into(),
                content: "权限判定全部在服务端完成，前端菜单与按钮仅做展示控制。本设计不涵盖范围：数据导出权限、外部系统对接权限，由专项规范另行约束。".into(),
                doc_name: String::new(),
                folder_path: String::new(),
                context: String::new(),
            }])
            .unwrap();
        let allow = vec!["c3".to_string()];
        let hits = index
            .search_phrase(&["不涵".to_string(), "涵盖".to_string()], &allow, 5)
            .unwrap();
        assert_eq!(hits.len(), 1, "「不涵盖」短语应命中目标切片");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parent_path_title_is_searchable() {
        // 章节父链进 title 索引：查询「权限细化设计 边界」应命中 title 含
        // 「范围与边界 · 覆盖范围」的子节分段——此前「边界」一词只出现在
        // 1.4 标题行与目录，正文子节的分段永远检不到，模型只能拿目录推断
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-path-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[
                FtsDoc {
                    chunk_id: "c-toc".into(),
                    doc_id: "d1".into(),
                    title: "目录".into(),
                    content: "1.4 范围与边界：1.4.1 覆盖范围、1.4.2 不涵盖范围、1.4.3 关于数据源重构的界定。".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
                FtsDoc {
                    chunk_id: "c-body".into(),
                    doc_id: "d1".into(),
                    title: "范围与边界 · 覆盖范围".into(),
                    content: "平台级功能权限与数据权限的配置化改造，包括菜单、权限点、授权关系、用户直配。".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
            ])
            .unwrap();
        let allow = vec!["c-toc".to_string(), "c-body".to_string()];
        let hits = index.search("权限细化设计 边界", &allow, 5).unwrap();
        assert!(
            hits.iter().any(|hit| hit.0 == "c-body"),
            "正文子节（title 带父链「范围与边界」）应被召回，实际 {:?}",
            hits
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn boundary_expansion_query_recalls_section_body() {
        // 复现用户真实输入「详细展开说说权限细化设计中的范围和边界」的完整链路：
        // 检索词（extract_retrieval_terms）= 「详细展开说说权限细化设计 范围 边界」。
        // 修复前：关键词截断丢掉「边界」→ 正文子节 coord=0 完全无法命中，
        // 只有目录段（目录行恰好含「边界」字样）与 1.1/2.5 等泛权限段命中；
        // 修复后：正文子节 title 带父链「范围与边界 · 覆盖范围」，
        // 「边界」区分词直接命中且靠 title BM25 排前
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-14-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        let docs = [
            ("c-toc", "目录", "1.4 范围与边界：1.4.1 覆盖范围、1.4.2 不涵盖范围、1.4.3 关于数据源重构的界定。"),
            ("c-body", "范围与边界 · 覆盖范围", "平台级功能权限与数据权限的配置化改造，包括菜单、权限点、授权关系、用户直配、前端动态菜单与按钮级权限。"),
            ("c-1-1", "背景与目标", "eBot 平台的权限体系当前由内置角色硬编码，本方案将权限升级为平台级能力，功能权限与数据权限全部配置化。"),
            ("c-2-3", "数据权限现状", "数据权限是现有体系的强项，语义成熟、覆盖完整，本方案完整保留。"),
            ("c-2-6", "问题与差距", "功能权限硬编码、管理组无门禁、按钮级权限缺失等 12 项差距需要解决。"),
        ];
        let fts_docs: Vec<FtsDoc> = docs
            .iter()
            .map(|(id, title, content)| FtsDoc {
                chunk_id: (*id).into(),
                doc_id: "d1".into(),
                title: (*title).into(),
                content: (*content).into(),
                doc_name: String::new(),
                folder_path: String::new(),
                context: String::new(),
            })
            .collect();
        index.upsert_chunks(&fts_docs).unwrap();
        let allow: Vec<String> = docs.iter().map(|(id, _, _)| (*id).to_string()).collect();

        let hits = index
            .search("详细展开说说权限细化设计 范围 边界", &allow, 5)
            .unwrap();
        assert!(
            hits.iter().any(|hit| hit.0 == "c-body"),
            "1.4 正文子节必须被召回，实际 {:?}",
            hits
        );
        // 正文子节应排进前 2（title 短字段命中「边界」的 BM25 权重高于目录段）
        let top2: Vec<&str> = hits.iter().take(2).map(|hit| hit.0.as_str()).collect();
        assert!(
            top2.contains(&"c-body"),
            "正文子节应排进前 2，实际 {:?}",
            hits
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn title_hits_outrank_content_hits() {
        // 字段加权（标题^3 / 内容^1，对齐 eBot FtsConstants）：title 含查询词
        // 的分段应排在仅 content 顺带提及（且篇幅更长稀释权重）的分段之前
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-boost-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[
                FtsDoc {
                    chunk_id: "c-title".into(),
                    doc_id: "d1".into(),
                    title: "权限判定规则".into(),
                    content: "菜单展示。".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
                FtsDoc {
                    chunk_id: "c-content".into(),
                    doc_id: "d1".into(),
                    title: "会议纪要".into(),
                    content: "本段正文顺带讨论了权限的展示逻辑，篇幅较长用于稀释字段权重差异，权限一词出现在正文中部，另外还记录了权限相关的其他事项与补充说明，让内容字段明显更长以压低单词条目权重。".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
            ])
            .unwrap();
        let allow = vec!["c-title".to_string(), "c-content".to_string()];
        let hits = index.search("权限", &allow, 5).unwrap();
        assert!(hits.len() == 2, "两篇都应命中，实际 {:?}", hits);
        assert_eq!(hits[0].0, "c-title", "title 命中应排在 content 命中之前，实际 {:?}", hits);
        // 加权后分差 ≥1.2 倍（content 的 tf 与 fieldnorm 会稀释部分 boost 差距）
        assert!(
            hits[0].1 > hits[1].1 * 1.2,
            "标题^3 加权后分差应显著，实际 {:?}",
            hits
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn meaningful_terms_and_phrase_runs_strip_question_words() {
        // 疑问 / 口语词不进有效词（「什么样」等噪声不该干扰相关性判定）
        let terms = meaningful_query_terms("记录表单格式是什么样的");
        assert!(terms.contains(&"记录".to_string()), "{terms:?}");
        assert!(terms.contains(&"表单".to_string()), "{terms:?}");
        assert!(terms.contains(&"格式".to_string()), "{terms:?}");
        assert!(!terms.iter().any(|t| t.contains("样")), "疑问词不应成为有效词，{terms:?}");
        // 无关问题：有效词全不在权限文档里（覆盖率 0 → 相关性门槛拒绝）
        let query = "什么是慢阻肺";
        let terms = meaningful_query_terms(query);
        assert_eq!(terms, vec!["慢阻".to_string(), "阻肺".to_string()]);
        let doc_text = "eBot 平台的权限体系当前由内置角色硬编码".to_lowercase();
        let matched = terms.iter().filter(|t| doc_text.contains(&***t)).count();
        assert_eq!(matched, 0, "无关问题不应命中任何有效词");
        // 标题整串意图片段（≥3 字）：用于「标题强命中」判定
        let runs = query_phrase_runs("权限细化 范围与边界");
        assert!(runs.iter().any(|r| r == "范围与边界"), "{runs:?}");
        let runs = query_phrase_runs("什么是慢阻肺");
        assert!(runs.iter().any(|r| r == "慢阻肺"), "{runs:?}");
    }

    #[test]
    fn lexical_terms_strip_question_words_and_fall_back() {
        // 口语化长问题：疑问 / 口语词不进入词法通道（AND / OR / 区分词）
        let terms = lexical_terms("详细展开说说住宿标准有哪些");
        assert!(terms.contains(&"住宿".to_string()), "{terms:?}");
        assert!(terms.contains(&"标准".to_string()), "{terms:?}");
        for noise in ["详细", "细展", "展开", "开说", "说说", "哪些"] {
            assert!(
                !terms.iter().any(|term| term == noise),
                "噪声词 {noise} 不应进入词法通道：{terms:?}"
            );
        }
        // 剥词后无有效词（纯口语 / 单字）→ 回退原文分词，避免空查询零召回
        let fallback = lexical_terms("详细");
        assert!(!fallback.is_empty(), "剥空时应回退原文分词");
        assert!(fallback.iter().any(|term| term == "详细"), "{fallback:?}");
    }

    #[test]
    fn section_number_query_hits_heading_path() {
        // 真实形态：DOCX 数字样式标题修复后，1.4 节分段 title 为
        // 「第 1 章 引言 · 1.4 范围与边界 · 1.4.2 不涵盖范围」类父链；
        // 用户问「原文档第 1.4 节是什么内容」→ 检索词含 `1.4`，
        // 字面短语必须命中标题（此前 tokenize 拆散 1/4、短语只查正文）
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-secnum-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        let docs = [
            ("c-toc", "目录", "1.4 范围与边界 3 / 1.4.1 涵盖范围 3 / 1.4.2 不涵盖范围 4"),
            ("c-cover", "第 1 章 引言 · 1.4 范围与边界 · 1.4.1 涵盖范围", "功能权限模型设计：权限点、管理组、菜单/按钮、用户直配及其判定算法。"),
            ("c-exclude", "第 1 章 引言 · 1.4 范围与边界 · 1.4.2 不涵盖范围", "认证方式改造、多租户隔离不在本次范围。"),
            ("c-other", "第 5 章 后端设计 · 5.9 数据权限收口", "数据权限服务收口与去重，查询统一走标签判定。"),
            ("c-fill1", "会议纪要", "周三例会讨论了季度目标与人员安排。"),
            ("c-fill2", "发布公告", "系统将于周末进行例行维护，期间服务短暂不可用。"),
        ];
        let fts_docs: Vec<FtsDoc> = docs
            .iter()
            .map(|(id, title, content)| FtsDoc {
                chunk_id: (*id).into(),
                doc_id: "d1".into(),
                title: (*title).into(),
                content: (*content).into(),
                doc_name: String::new(),
                folder_path: String::new(),
                context: String::new(),
            })
            .collect();
        index.upsert_chunks(&fts_docs).unwrap();
        let allow: Vec<String> = docs.iter().map(|(id, _, _)| (*id).to_string()).collect();

        // 用户问「原文档第 1.4 节是什么内容」→ 检索词保留 1.4（编号字面量整词）。
        // 检索词提取原属 agent::scenario（已随脚本化编排移除），此处直接用查询原文。
        let query = "原文档 1.4 节是什么内容";

        let hits = index.search(&query, &allow, 5).unwrap();
        assert!(!hits.is_empty(), "查询 {query:?} 应命中");
        let top_ids: Vec<&str> = hits.iter().take(3).map(|h| h.0.as_str()).collect();
        assert!(
            top_ids.contains(&"c-cover") || top_ids.contains(&"c-exclude"),
            "1.4 节正文分段应排前（不能只有目录段），实际 {hits:?}"
        );
        assert!(
            top_ids[0] == "c-cover" || top_ids[0] == "c-exclude" || top_ids[0] == "c-toc",
            "实际 {hits:?}"
        );

        // 直接短语：字面量 1.4 作为单 token 短语——c-cover / c-exclude 正文
        // 不含 1.4，只能靠 title 字段的短语命中（短语轮覆盖标题字段的验证）
        let phrases = query_phrases("原文档第 1.4 节是什么内容");
        assert!(
            phrases.contains(&vec!["1.4".to_string()]),
            "字面量 1.4 应独立成短语，实际 {phrases:?}"
        );
        let phrase_hits = index.search_phrase(&["1.4".to_string()], &allow, 5).unwrap();
        let phrase_ids: Vec<&str> = phrase_hits.iter().map(|h| h.0.as_str()).collect();
        assert!(
            phrase_ids.contains(&"c-cover") && phrase_ids.contains(&"c-exclude"),
            "1.4 短语应命中标题字段的分段，实际 {phrase_ids:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn doc_name_and_context_fields_participate_in_retrieval() {
        // 检索增强（G1/G2）：文档名与上下文卡参与全文检索——
        // ① 问「维保合同 服务期限」：目标分段正文不含「维保」「合同」字样，
        //    只能靠 doc_name 字段命中「维保合同」；无文档名的干扰段不被误抬；
        // ② 卡片独有词（「付款方式」只在 context 字段）也能召回目标分段；
        // ③ 短语「维保合同」整串命中 doc_name 字段（短语轮覆盖文档名的验证）
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-ctx-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[
                FtsDoc {
                    chunk_id: "c-target".into(),
                    doc_id: "d1".into(),
                    title: "三、服务期限与费用".into(),
                    content: "乙方为甲方提供原厂服务，期限自2024年1月1日起至2024年12月31日止。".into(),
                    doc_name: "2024服务器维保合同.pdf".into(),
                    folder_path: String::new(),
                    context: "出自《2024服务器维保合同》第三章。约定服务期限与付款方式。关键实体：华为技术有限公司、12万元。".into(),
                },
                FtsDoc {
                    chunk_id: "c-other".into(),
                    doc_id: "d2".into(),
                    title: "会议纪要".into(),
                    content: "周三例会讨论了季度目标与人员安排。".into(),
                    doc_name: String::new(),
                    folder_path: String::new(),
                    context: String::new(),
                },
            ])
            .unwrap();
        let allow = vec!["c-target".to_string(), "c-other".to_string()];

        // ① 文档名信号：目标段正文不含「维保」「合同」，只能靠 doc_name 命中
        let hits = index.search("维保合同 服务期限", &allow, 5).unwrap();
        assert_eq!(hits.first().map(|hit| hit.0.as_str()), Some("c-target"), "{hits:?}");

        // ② 上下文卡信号：「付款方式」只出现在 context 字段
        let hits = index.search("付款方式", &allow, 5).unwrap();
        assert!(
            hits.iter().any(|hit| hit.0 == "c-target"),
            "卡片独有词应经 context 字段召回，实际 {hits:?}"
        );

        // ③ 文档名短语：整串「维保合同」在 doc_name 字段连续出现
        let hits = index.search_phrase(
            &["维保".to_string(), "保合".to_string(), "合同".to_string()],
            &allow,
            5,
        ).unwrap();
        assert!(
            hits.iter().any(|hit| hit.0 == "c-target"),
            "文档名短语应命中 doc_name 字段，实际 {hits:?}"
        );

        // 无关查询不因字段增多而放水：两文档都不含「慢阻肺」时应零命中
        let hits = index.search("慢阻肺", &allow, 5).unwrap();
        assert!(hits.is_empty(), "无关查询不应命中，实际 {hits:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文件夹路径字段（v4）：只在开关打开时写入索引；命中可召回，且空路径
    /// 不参与任何查询
    #[test]
    fn folder_path_is_searchable_and_empty_path_is_inert() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sanctum-fts-folder-test-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut index = FtsIndex::open(&dir).unwrap();
        index
            .upsert_chunks(&[
                FtsDoc {
                    chunk_id: "c-folder".into(),
                    doc_id: "d1".into(),
                    title: "年假".into(),
                    content: "员工每年享有十天带薪休假，需提前申请。".into(),
                    doc_name: "员工手册.md".into(),
                    folder_path: "制度 / 人事制度".into(),
                    context: String::new(),
                },
                FtsDoc {
                    chunk_id: "c-root".into(),
                    doc_id: "d2".into(),
                    title: "考勤".into(),
                    content: "每日上下班需在系统中打卡。".into(),
                    doc_name: "考勤制度.md".into(),
                    folder_path: String::new(),
                    context: String::new(),
                },
            ])
            .unwrap();
        let allow = vec!["c-folder".to_string(), "c-root".to_string()];

        // 文件夹名「人事制度」只出现在 folder_path 字段 → 仍可召回
        let hits = index.search("人事制度", &allow, 5).unwrap();
        assert!(
            hits.iter().any(|hit| hit.0 == "c-folder"),
            "文件夹路径应参与召回，实际 {hits:?}"
        );
        let phrase = index
            .search_phrase(
                &["人事".to_string(), "事制".to_string(), "制度".to_string()],
                &allow,
                5,
            )
            .unwrap();
        assert!(
            phrase.iter().any(|hit| hit.0 == "c-folder"),
            "文件夹路径短语应命中，实际 {phrase:?}"
        );

        // 空 folder_path 的文档不参与文件夹短语命中（词法 OR 兜底候选仍会
        // 返回，由检索红线按覆盖率剔除——这里只验证字段本身没有串味）
        let phrase = index
            .search_phrase(
                &["人事".to_string(), "事制".to_string(), "制度".to_string()],
                &["c-root".to_string()],
                5,
            )
            .unwrap();
        assert!(phrase.is_empty(), "空路径不应短语命中，实际 {phrase:?}");
        let hits = index.search("慢阻肺", &allow, 5).unwrap();
        assert!(hits.is_empty(), "无关查询不应命中，实际 {hits:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
