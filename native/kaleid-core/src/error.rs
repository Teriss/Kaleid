use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("{0}")]
    Message(String),

    #[error("JavaScript execution error: {0}")]
    Js(String),

    #[error("JavaScript execution timed out or interrupted")]
    Interrupted,

    #[error("JavaScript memory limit exceeded")]
    MemoryLimit,

    #[error("Wire protocol error: {0}")]
    Wire(String),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type CoreResult<T> = Result<T, CoreError>;

impl CoreError {
    pub fn msg(text: impl Into<String>) -> Self {
        Self::Message(text.into())
    }
}
