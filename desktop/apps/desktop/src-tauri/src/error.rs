//! 统一错误类型：所有命令以字符串形式把错误带回前端（前端 toast / 消息内联展示）。

use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    Message(String),
    #[error("数据库错误：{0}")]
    Db(#[from] rusqlite::Error),
    #[error("索引错误：{0}")]
    Index(String),
    #[error("网络错误：{0}")]
    Net(String),
    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("JSON 错误：{0}")]
    Json(#[from] serde_json::Error),
    #[error("请求错误：{0}")]
    Reqwest(#[from] reqwest::Error),
}

impl AppError {
    pub fn msg(text: impl Into<String>) -> Self {
        AppError::Message(text.into())
    }
}

impl From<tantivy::TantivyError> for AppError {
    fn from(error: tantivy::TantivyError) -> Self {
        AppError::Index(error.to_string())
    }
}

impl From<monavec_core::MonaVecError> for AppError {
    fn from(error: monavec_core::MonaVecError) -> Self {
        AppError::Index(format!("向量索引：{error}"))
    }
}

// Tauri 命令要求错误实现 Serialize：序列化为 { code, message } 结构，
// 前端收到的是带 message 字段的对象，便于直接展示。
impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("AppError", 2)?;
        let code = match self {
            AppError::Message(_) => "message",
            AppError::Db(_) => "db",
            AppError::Index(_) => "index",
            AppError::Net(_) => "net",
            AppError::Io(_) => "io",
            AppError::Json(_) => "json",
            AppError::Reqwest(_) => "reqwest",
        };
        state.serialize_field("code", code)?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;
