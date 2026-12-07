use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoreError {
    pub status: u16,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}
impl CoreError {
    pub fn new(status: u16, error: impl Into<String>) -> Self {
        Self {
            status,
            error: error.into(),
            details: None,
        }
    }
    pub(crate) fn validation(issues: Vec<Value>) -> Self {
        Self {
            status: 400,
            error: "请求参数无效".into(),
            details: Some(json!(issues)),
        }
    }
    pub(crate) fn field(path: &str, message: impl Into<String>) -> Self {
        Self::validation(vec![json!({"path":path,"message":message.into()})])
    }
}
impl std::fmt::Display for CoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.error)
    }
}
impl std::error::Error for CoreError {}
impl From<rusqlite::Error> for CoreError {
    fn from(error: rusqlite::Error) -> Self {
        if let rusqlite::Error::SqliteFailure(code, _) = &error {
            use rusqlite::ErrorCode;
            if matches!(
                code.code,
                ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
            ) {
                return Self::new(503, "数据库忙，请稍后重试");
            }
            if code.code == ErrorCode::ConstraintViolation {
                return if matches!(code.extended_code, 1555 | 2067 | 787) {
                    Self::new(409, "记录已存在或已被其他记录引用")
                } else {
                    Self::new(400, "数据不符合数据库约束")
                };
            }
        }
        Self::new(500, "服务器内部错误")
    }
}
impl From<std::io::Error> for CoreError {
    fn from(_: std::io::Error) -> Self {
        Self::new(500, "服务器内部错误")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialized_errors_match_node_response_shapes() {
        let plain =
            serde_json::to_value(CoreError::new(409, "记录已存在或已被其他记录引用")).unwrap();
        assert_eq!(
            plain,
            json!({"status":409,"error":"记录已存在或已被其他记录引用"})
        );
        let decoded: CoreError = serde_json::from_value(plain).unwrap();
        assert!(decoded.details.is_none());
        assert_eq!(
            serde_json::to_value(CoreError::field("amount", "必须为正整数")).unwrap(),
            json!({"status":400,"error":"请求参数无效","details":[{"path":"amount","message":"必须为正整数"}]})
        );
    }
}
