/**
 * 推理参数映射表达式（受限 CEL 子集）。
 *
 * 对标 ZCode `packages/model-option-map`：每个模型只有一份映射表达式，
 * 变量 `reasoningLevel` 取当前档位原文，表达式必须返回一个 JSON 对象；
 * 该对象会按顶层字段合并进请求体。与 ZCode 的差异仅在执行位置：
 * 本项目在前端保存时逐档求值并落库（reasoningMaps），后端直接消费结果，
 * 避免在 TS / Rust 两侧维护两套表达式引擎。
 *
 * 语法边界（刻意收窄，禁止 eval / 函数调用 / 成员访问）：
 * - 字面量：字符串、数字、布尔、null；
 * - 对象 / 数组字面量（对象键必须是字符串字面量）；
 * - 变量：reasoningLevel；
 * - 运算：?: == != && || ! < <= > >= + - * / %；
 * - 括号。
 */

/** JSON 值（表达式求值结果只允许 JSON 类型） */
export type ReasoningJsonValue =
  | string
  | number
  | boolean
  | null
  | ReasoningJsonValue[]
  | { [key: string]: ReasoningJsonValue };

/** JSON 对象（映射表达式的最终结果） */
export type ReasoningMapObject = { [key: string]: ReasoningJsonValue };

/** 表达式里唯一允许的变量名 */
export const REASONING_LEVEL_VARIABLE = "reasoningLevel";

/**
 * 映射留空时的默认表达式：按档位下发 OpenAI 兼容推理强度字段。
 * 与后端 `DEFAULT_REASONING_MAP`（reasoning.rs）保持同口径；
 * Anthropic messages 不接受该字段，需要用户显式配置 thinking 映射。
 */
export const DEFAULT_REASONING_MAP =
  '{ "reasoning_effort": reasoningLevel }';

/**
 * 请求体保留字段：映射只能追加模型参数，不能改写消息 / 工具 / 流式等框架字段。
 * 前端保存时阻断，后端注入前再做一次防御性过滤。
 */
export const RESERVED_REQUEST_FIELDS = [
  "model",
  "messages",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "system",
  "max_tokens",
  "max_completion_tokens",
] as const;

const RESERVED_FIELD_SET = new Set<string>(RESERVED_REQUEST_FIELDS);

/** 表达式错误：offset 为 0 基字符偏移，UI 可据此定位 */
export class ReasoningMapError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message}（位置 ${offset + 1}）`);
    this.name = "ReasoningMapError";
    this.offset = offset;
  }
}

/* ============ Tokenizer ============ */

type TokenKind =
  "identifier" | "string" | "number" | "operator" | "punctuation" | "eof";

type Token = {
  kind: TokenKind;
  value: string;
  offset: number;
  end: number;
};

const DOUBLE_OPERATORS = new Set(["&&", "||", "==", "!=", "<=", ">="]);
const SINGLE_OPERATORS = new Set(["+", "-", "*", "/", "%", "!", "<", ">"]);
const PUNCTUATION = new Set(["{", "}", "[", "]", "(", ")", ",", ":", "?", "."]);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let offset = 0;

  while (offset < source.length) {
    const character = source[offset]!;
    if (/\s/u.test(character)) {
      offset += 1;
      continue;
    }

    if (character === "'" || character === '"') {
      const token = readString(source, offset, character);
      tokens.push(token);
      offset = token.end;
      continue;
    }

    if (/[0-9]/u.test(character)) {
      const token = readNumber(source, offset);
      tokens.push(token);
      offset = token.end;
      continue;
    }

    if (/[A-Za-z_]/u.test(character)) {
      const end = readWhile(source, offset + 1, /[A-Za-z0-9_]/u);
      tokens.push({
        kind: "identifier",
        value: source.slice(offset, end),
        offset,
        end,
      });
      offset = end;
      continue;
    }

    const pair = source.slice(offset, offset + 2);
    if (DOUBLE_OPERATORS.has(pair)) {
      tokens.push({ kind: "operator", value: pair, offset, end: offset + 2 });
      offset += 2;
      continue;
    }
    if (SINGLE_OPERATORS.has(character)) {
      tokens.push({
        kind: "operator",
        value: character,
        offset,
        end: offset + 1,
      });
      offset += 1;
      continue;
    }
    if (PUNCTUATION.has(character)) {
      tokens.push({
        kind: "punctuation",
        value: character,
        offset,
        end: offset + 1,
      });
      offset += 1;
      continue;
    }

    throw new ReasoningMapError(
      `不支持的字符 ${JSON.stringify(character)}`,
      offset,
    );
  }

  tokens.push({
    kind: "eof",
    value: "",
    offset: source.length,
    end: source.length,
  });
  return tokens;
}

function readNumber(source: string, offset: number): Token {
  const match = source
    .slice(offset)
    .match(/^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u);
  if (!match) {
    throw new ReasoningMapError("数字字面量不合法", offset);
  }
  const value = match[0];
  return { kind: "number", value, offset, end: offset + value.length };
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  "'": "'",
  '"': '"',
  "\\": "\\",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
});

function readString(source: string, offset: number, quote: "'" | '"'): Token {
  let cursor = offset + 1;
  let value = "";

  while (cursor < source.length) {
    const character = source[cursor]!;
    if (character === quote) {
      return { kind: "string", value, offset, end: cursor + 1 };
    }
    if (character === "\n" || character === "\r") {
      throw new ReasoningMapError("字符串字面量未闭合", offset);
    }
    if (character !== "\\") {
      value += character;
      cursor += 1;
      continue;
    }

    const escapeOffset = cursor;
    cursor += 1;
    const escaped = source[cursor];
    if (escaped === undefined) {
      throw new ReasoningMapError("字符串转义未闭合", escapeOffset);
    }
    const simple = SIMPLE_ESCAPES[escaped];
    if (simple !== undefined) {
      value += simple;
      cursor += 1;
      continue;
    }
    if (escaped === "u") {
      const digits = source.slice(cursor + 1, cursor + 5);
      if (!/^[0-9A-Fa-f]{4}$/u.test(digits)) {
        throw new ReasoningMapError("Unicode 转义不合法", escapeOffset);
      }
      value += String.fromCharCode(Number.parseInt(digits, 16));
      cursor += 5;
      continue;
    }
    throw new ReasoningMapError(
      `不支持的字符串转义 \\${escaped}`,
      escapeOffset,
    );
  }

  throw new ReasoningMapError("字符串字面量未闭合", offset);
}

function readWhile(source: string, offset: number, pattern: RegExp): number {
  let cursor = offset;
  while (cursor < source.length && pattern.test(source[cursor]!)) {
    cursor += 1;
  }
  return cursor;
}

/* ============ AST / Parser ============ */

type Expression =
  | {
      type: "literal";
      value: string | number | boolean | null;
      offset: number;
    }
  | { type: "input"; offset: number }
  | { type: "array"; elements: Expression[]; offset: number }
  | {
      type: "object";
      entries: { key: string; value: Expression; offset: number }[];
      offset: number;
    }
  | {
      type: "unary";
      operator: "!" | "-" | "+";
      operand: Expression;
      offset: number;
    }
  | {
      type: "binary";
      operator: string;
      left: Expression;
      right: Expression;
      offset: number;
    }
  | {
      type: "conditional";
      condition: Expression;
      whenTrue: Expression;
      whenFalse: Expression;
      offset: number;
    };

class Parser {
  private index = 0;
  private readonly tokens: readonly Token[];

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  parse(): Expression {
    const expression = this.parseConditional();
    const trailing = this.current();
    if (trailing.kind !== "eof") {
      if (trailing.value === ".") {
        throw new ReasoningMapError("不支持成员访问", trailing.offset);
      }
      if (trailing.value === "(") {
        throw new ReasoningMapError("不支持函数调用", trailing.offset);
      }
      throw new ReasoningMapError(
        `多余的符号 ${JSON.stringify(trailing.value)}`,
        trailing.offset,
      );
    }
    return expression;
  }

  private parseConditional(): Expression {
    const condition = this.parseLogicalOr();
    if (!this.consume("?")) {
      return condition;
    }
    const whenTrue = this.parseConditional();
    this.expect(":");
    const whenFalse = this.parseConditional();
    return {
      type: "conditional",
      condition,
      whenTrue,
      whenFalse,
      offset: condition.offset,
    };
  }

  private parseLogicalOr(): Expression {
    return this.parseBinary(() => this.parseLogicalAnd(), new Set(["||"]));
  }

  private parseLogicalAnd(): Expression {
    return this.parseBinary(() => this.parseEquality(), new Set(["&&"]));
  }

  private parseEquality(): Expression {
    return this.parseBinary(
      () => this.parseRelational(),
      new Set(["==", "!="]),
    );
  }

  private parseRelational(): Expression {
    return this.parseBinary(
      () => this.parseAdditive(),
      new Set(["<", "<=", ">", ">="]),
    );
  }

  private parseAdditive(): Expression {
    return this.parseBinary(
      () => this.parseMultiplicative(),
      new Set(["+", "-"]),
    );
  }

  private parseMultiplicative(): Expression {
    return this.parseBinary(() => this.parseUnary(), new Set(["*", "/", "%"]));
  }

  private parseBinary(
    parseOperand: () => Expression,
    operators: ReadonlySet<string>,
  ): Expression {
    let expression = parseOperand();
    while (
      this.current().kind === "operator" &&
      operators.has(this.current().value)
    ) {
      const operator = this.advance();
      expression = {
        type: "binary",
        operator: operator.value,
        left: expression,
        right: parseOperand(),
        offset: operator.offset,
      };
    }
    return expression;
  }

  private parseUnary(): Expression {
    const token = this.current();
    if (
      token.kind === "operator" &&
      (token.value === "!" || token.value === "-" || token.value === "+")
    ) {
      this.advance();
      return {
        type: "unary",
        operator: token.value,
        operand: this.parseUnary(),
        offset: token.offset,
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Expression {
    const token = this.advance();

    if (token.kind === "number") {
      const value = Number(token.value);
      if (
        !Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value))
      ) {
        throw new ReasoningMapError("数字超出 JSON 安全范围", token.offset);
      }
      return { type: "literal", value, offset: token.offset };
    }

    if (token.kind === "string") {
      return { type: "literal", value: token.value, offset: token.offset };
    }

    if (token.kind === "identifier") {
      if (this.current().value === ".") {
        throw new ReasoningMapError("不支持成员访问", this.current().offset);
      }
      if (this.current().value === "(") {
        throw new ReasoningMapError("不支持函数调用", this.current().offset);
      }
      if (token.value === REASONING_LEVEL_VARIABLE) {
        return { type: "input", offset: token.offset };
      }
      if (token.value === "true" || token.value === "false") {
        return {
          type: "literal",
          value: token.value === "true",
          offset: token.offset,
        };
      }
      if (token.value === "null") {
        return { type: "literal", value: null, offset: token.offset };
      }
      throw new ReasoningMapError(
        `未知标识符 ${JSON.stringify(token.value)}；只允许变量 ${REASONING_LEVEL_VARIABLE}`,
        token.offset,
      );
    }

    if (token.value === "(") {
      const expression = this.parseConditional();
      this.expect(")");
      return expression;
    }
    if (token.value === "[") {
      return this.parseArray(token.offset);
    }
    if (token.value === "{") {
      return this.parseObject(token.offset);
    }

    throw new ReasoningMapError(
      `无法解析 ${JSON.stringify(token.value)}`,
      token.offset,
    );
  }

  private parseArray(offset: number): Expression {
    const elements: Expression[] = [];
    if (!this.consume("]")) {
      do {
        elements.push(this.parseConditional());
      } while (this.consume(","));
      this.expect("]");
    }
    return { type: "array", elements, offset };
  }

  private parseObject(offset: number): Expression {
    const entries: { key: string; value: Expression; offset: number }[] = [];
    const keys = new Set<string>();

    if (!this.consume("}")) {
      do {
        const key = this.advance();
        if (key.kind !== "string") {
          throw new ReasoningMapError("对象键必须是字符串字面量", key.offset);
        }
        if (keys.has(key.value)) {
          throw new ReasoningMapError(
            `对象键重复 ${JSON.stringify(key.value)}`,
            key.offset,
          );
        }
        keys.add(key.value);
        this.expect(":");
        entries.push({
          key: key.value,
          value: this.parseConditional(),
          offset: key.offset,
        });
      } while (this.consume(","));
      this.expect("}");
    }

    return { type: "object", entries, offset };
  }

  private consume(value: string): boolean {
    if (this.current().value !== value) {
      return false;
    }
    this.index += 1;
    return true;
  }

  private expect(value: string): Token {
    const token = this.current();
    if (token.value !== value) {
      throw new ReasoningMapError(
        `缺少 ${JSON.stringify(value)}`,
        token.offset,
      );
    }
    this.index += 1;
    return token;
  }

  private advance(): Token {
    const token = this.current();
    if (token.kind !== "eof") {
      this.index += 1;
    }
    return token;
  }

  private current(): Token {
    return this.tokens[this.index] ?? this.tokens[this.tokens.length - 1]!;
  }
}

/** 编译期形状校验：表达式顶层只能是对象字面量，或两分支都返回对象的三元表达式 */
function assertObjectResult(expression: Expression): void {
  if (expression.type === "object") {
    return;
  }
  if (expression.type === "conditional") {
    assertObjectResult(expression.whenTrue);
    assertObjectResult(expression.whenFalse);
    return;
  }
  throw new ReasoningMapError(
    "映射必须返回 JSON 对象（使用 { ... } 或三元表达式）",
    expression.offset,
  );
}

/* ============ Evaluator ============ */

function evaluate(expression: Expression, level: string): ReasoningJsonValue {
  switch (expression.type) {
    case "literal":
      return expression.value;
    case "input":
      return level;
    case "array":
      return expression.elements.map((element) => evaluate(element, level));
    case "object": {
      // 无原型对象：避免 "__proto__" 之类的键改写原型
      const result = Object.create(null) as {
        [key: string]: ReasoningJsonValue;
      };
      for (const entry of expression.entries) {
        result[entry.key] = evaluate(entry.value, level);
      }
      return result;
    }
    case "unary":
      return evaluateUnary(
        expression.operator,
        evaluate(expression.operand, level),
        expression.offset,
      );
    case "binary":
      return evaluateBinary(expression, level);
    case "conditional":
      return requireBoolean(
        evaluate(expression.condition, level),
        expression.condition.offset,
      )
        ? evaluate(expression.whenTrue, level)
        : evaluate(expression.whenFalse, level);
  }
}

function evaluateUnary(
  operator: "!" | "-" | "+",
  operand: ReasoningJsonValue,
  offset: number,
): ReasoningJsonValue {
  if (operator === "!") {
    return !requireBoolean(operand, offset);
  }
  const number = requireNumber(operand, offset);
  return assertNumber(operator === "-" ? -number : number, offset);
}

function evaluateBinary(
  expression: Extract<Expression, { type: "binary" }>,
  level: string,
): ReasoningJsonValue {
  const left = evaluate(expression.left, level);

  if (expression.operator === "&&") {
    return requireBoolean(left, expression.left.offset)
      ? requireBoolean(
          evaluate(expression.right, level),
          expression.right.offset,
        )
      : false;
  }
  if (expression.operator === "||") {
    return requireBoolean(left, expression.left.offset)
      ? true
      : requireBoolean(
          evaluate(expression.right, level),
          expression.right.offset,
        );
  }

  const right = evaluate(expression.right, level);
  switch (expression.operator) {
    case "==":
      return jsonEquals(left, right);
    case "!=":
      return !jsonEquals(left, right);
    case "+":
      if (typeof left === "string" && typeof right === "string") {
        return left + right;
      }
      return assertNumber(
        requireNumber(left, expression.left.offset) +
          requireNumber(right, expression.right.offset),
        expression.offset,
      );
    case "-":
    case "*":
    case "/":
    case "%": {
      const a = requireNumber(left, expression.left.offset);
      const b = requireNumber(right, expression.right.offset);
      const result =
        expression.operator === "-"
          ? a - b
          : expression.operator === "*"
            ? a * b
            : expression.operator === "/"
              ? a / b
              : a % b;
      return assertNumber(result, expression.offset);
    }
    case "<":
    case "<=":
    case ">":
    case ">=":
      return compare(left, right, expression.operator, expression.offset);
    default:
      throw new ReasoningMapError(
        `不支持的运算符 ${expression.operator}`,
        expression.offset,
      );
  }
}

function compare(
  left: ReasoningJsonValue,
  right: ReasoningJsonValue,
  operator: string,
  offset: number,
): boolean {
  if (
    typeof left !== typeof right ||
    (typeof left !== "number" && typeof left !== "string")
  ) {
    throw new ReasoningMapError(
      "比较运算两侧必须是同类型的数字或字符串",
      offset,
    );
  }
  const a = left as number | string;
  const b = right as number | string;
  const comparison = a < b ? -1 : a > b ? 1 : 0;
  if (operator === "<") return comparison < 0;
  if (operator === "<=") return comparison <= 0;
  if (operator === ">") return comparison > 0;
  return comparison >= 0;
}

function requireBoolean(value: ReasoningJsonValue, offset: number): boolean {
  if (typeof value !== "boolean") {
    throw new ReasoningMapError("此处需要布尔值", offset);
  }
  return value;
}

function requireNumber(value: ReasoningJsonValue, offset: number): number {
  if (typeof value !== "number") {
    throw new ReasoningMapError("此处需要数字", offset);
  }
  return value;
}

function assertNumber(value: number, offset: number): number {
  if (
    !Number.isFinite(value) ||
    (Number.isInteger(value) && !Number.isSafeInteger(value))
  ) {
    throw new ReasoningMapError("数字结果超出 JSON 安全范围", offset);
  }
  return value;
}

function jsonEquals(
  left: ReasoningJsonValue,
  right: ReasoningJsonValue,
): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => jsonEquals(entry, right[index]!))
    );
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.hasOwn(right, key) && jsonEquals(left[key]!, right[key]!),
      )
    );
  }
  return false;
}

/** JSON 对象判定（数组与 null 不算） */
export function isJsonObject(value: unknown): value is ReasoningMapObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/* ============ Public API ============ */

export type CompiledReasoningMap = {
  source: string;
  /** 按档位求值；结果保证是 JSON 对象 */
  evaluate(level: string): ReasoningMapObject;
};

const compileCache = new Map<string, CompiledReasoningMap>();

/**
 * 编译映射表达式。空表达式、语法错误、非对象结果都会抛
 * {@link ReasoningMapError}（带字符偏移）。
 */
export function compileReasoningMap(source: string): CompiledReasoningMap {
  const normalized = source.trim();
  if (!normalized) {
    throw new ReasoningMapError("映射表达式不能为空", 0);
  }
  const cached = compileCache.get(normalized);
  if (cached) {
    return cached;
  }

  const expression = new Parser(tokenize(normalized)).parse();
  assertObjectResult(expression);

  const program: CompiledReasoningMap = Object.freeze({
    source: normalized,
    evaluate(level: string): ReasoningMapObject {
      const result = evaluate(expression, level);
      if (!isJsonObject(result)) {
        throw new ReasoningMapError(
          "映射结果必须是 JSON 对象",
          expression.offset,
        );
      }
      return result;
    },
  });
  compileCache.set(normalized, program);
  return program;
}

/** 便捷入口：编译 + 求值一个档位 */
export function evaluateReasoningMap(
  source: string,
  level: string,
): ReasoningMapObject {
  return compileReasoningMap(source).evaluate(level);
}

/**
 * 逐档展开映射，返回「档位 → 请求体 JSON 文本」。
 * 空表达式或空档位表返回空对象；任一档求值失败会抛出原始错误。
 */
export function expandReasoningMaps(
  levels: readonly string[],
  source: string,
): Record<string, string> {
  const text = source.trim();
  if (!text || levels.length === 0) {
    return {};
  }
  const program = compileReasoningMap(text);
  const result: Record<string, string> = {};
  for (const level of levels) {
    result[level] = JSON.stringify(program.evaluate(level), null, 2);
  }
  return result;
}

/** 返回映射中命中的请求体保留字段（空数组 = 通过） */
export function reservedReasoningFields(mapping: ReasoningMapObject): string[] {
  return Object.keys(mapping).filter((key) => RESERVED_FIELD_SET.has(key));
}

/** 映射对象的展示文本（保存时不改写用户输入，仅预览 / 落库用） */
export function formatReasoningMap(mapping: ReasoningMapObject): string {
  return JSON.stringify(mapping, null, 2);
}
