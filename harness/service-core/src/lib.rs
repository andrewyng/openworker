//! Service v1 wire contract. Request authentication and execution stay with the host.
use axum::{http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};

pub const TEXT_BYTES: usize = 32000;
const KEY_BYTES: usize = 100;

pub fn capabilities(id: &str, namespace: &str, mut profile: Value) -> Json<Value> {
    profile["apiVersion"] = json!("1");
    profile["serviceId"] = json!(id);
    profile["namespace"] = json!(namespace);
    profile["features"]["sessions"] = json!(true);
    profile["features"]["events"] = json!("sse");
    profile["features"]["controls"] = json!(true);
    profile["limits"]["textBytes"] = json!(TEXT_BYTES);
    profile["limits"]["idempotencyKeyBytes"] = json!(KEY_BYTES);
    Json(profile)
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidKey;
pub enum KeyFormat {
    // Standalone keys can also be used as path components.
    Segment,
    // Cluster hashes keys with the authenticated actor and scope.
    Opaque,
}
pub fn request_key(headers: &HeaderMap, format: KeyFormat) -> Result<&str, InvalidKey> {
    let key = headers
        .get("idempotency-key")
        .and_then(|k| k.to_str().ok())
        .ok_or(InvalidKey)?;
    if key.is_empty()
        || key.len() > KEY_BYTES
        || !key.bytes().all(|b| match format {
            KeyFormat::Segment => b.is_ascii_alphanumeric() || b"-_.".contains(&b),
            KeyFormat::Opaque => b.is_ascii_graphic(),
        })
    {
        return Err(InvalidKey);
    }
    Ok(key)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Control<A> {
    pub run_id: String,
    pub action: A,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_profile_features_and_limits() {
        let Json(v) = capabilities(
            "s",
            "ns",
            json!({"features":{"teams":true},"limits":{"extra":12}}),
        );
        assert_eq!(v["features"]["teams"], true);
        assert_eq!(v["limits"]["extra"], 12);
        assert_eq!(v["features"]["events"], "sse");
        assert_eq!(v["limits"]["textBytes"], TEXT_BYTES);
        assert!(v["features"].get("attachments").is_none());
    }
    #[test]
    fn legacy_keys_keep_their_original_scope() {
        let mut h = HeaderMap::new();
        assert!(request_key(&h, KeyFormat::Segment).is_err());
        for (value, segment, opaque) in [
            ("a_b-c.1", true, true),
            ("a/b", false, true),
            ("a b", false, false),
            (&"x".repeat(101), false, false),
        ] {
            h.insert("idempotency-key", value.parse().unwrap());
            assert_eq!(request_key(&h, KeyFormat::Segment).is_ok(), segment);
            assert_eq!(request_key(&h, KeyFormat::Opaque).is_ok(), opaque);
        }
        assert!(serde_json::from_value::<Control<Value>>(
            json!({"runId":"r","action":{},"extra":true})
        )
        .is_err());
    }
}
