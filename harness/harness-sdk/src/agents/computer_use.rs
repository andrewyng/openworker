//! Screen access for one session: the application grants it, reads it and ends
//! it. The model can never do any of the three. Works with any engine that
//! reports the `computer_use` capability, whether or not this crate links the tool.
use crate::{Error, HarnessClient};
use serde_json::{json, Value};
use std::time::Duration;

const TOOL: &str = "computer.use";
const DEFAULT_SECONDS: u64 = 300;

/// What the application grants. There is no default for `input`: seeing the
/// screen and controlling it are separate decisions for a person to make.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ComputerAccess {
    /// `false`: the model may only look. `true`: it may also click and type.
    pub input: bool,
    /// Whole seconds, from one minute to one day.
    pub duration: Duration,
    /// `false`: access ends with the first turn that uses it. `true`: it stays
    /// for later turns of this session too, until `duration` runs out.
    pub for_session: bool,
}
impl ComputerAccess {
    /// Look only, for five minutes.
    pub fn view() -> Self {
        Self {
            input: false,
            duration: Duration::from_secs(DEFAULT_SECONDS),
            for_session: false,
        }
    }
    /// Look, click and type, for five minutes.
    pub fn control() -> Self {
        Self {
            input: true,
            duration: Duration::from_secs(DEFAULT_SECONDS),
            for_session: false,
        }
    }
    /// Keep access for later turns of this session, not only the next one that
    /// uses it. Set a `duration` long enough for the session.
    pub fn for_session(mut self) -> Self {
        self.for_session = true;
        self
    }
    pub fn duration(mut self, duration: Duration) -> Self {
        self.duration = duration;
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComputerStatus {
    pub enabled: bool,
    /// Whether clicking and typing are allowed. Always `false` when not enabled.
    pub input: bool,
    /// Whether access stays for later turns of this session. `false` when not enabled.
    pub for_session: bool,
    /// Time left on the grant. `None` when not enabled.
    pub seconds_left: Option<u64>,
    /// Why access is off: `not_enabled`, `stopped`, `expired`, `task_finished`,
    /// `task_failed`, `emergency_stop`, `screen_locked` or `computer_slept`.
    /// `None` when enabled.
    pub off_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComputerUseError {
    /// This engine does not hold the computer-use tool. No request was sent.
    NotAvailable,
    /// The engine holds the tool but cannot act on this operating system.
    /// No request was sent.
    UnsupportedPlatform,
    /// Another conversation holds the screen. Stop it there first.
    Busy,
    /// The session's agent does not list `computer.use` in its tools.
    ToolNotListed,
    Other(Error),
}
impl std::fmt::Display for ComputerUseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotAvailable => f.write_str("This harness does not provide computer use"),
            Self::UnsupportedPlatform => {
                f.write_str("Computer use is not available on this operating system")
            }
            Self::Busy => f.write_str("Another conversation holds screen access; stop it first"),
            Self::ToolNotListed => {
                f.write_str("This session's agent does not list the computer.use tool")
            }
            Self::Other(error) => std::fmt::Display::fmt(error, f),
        }
    }
}
impl std::error::Error for ComputerUseError {}
impl From<Error> for ComputerUseError {
    fn from(error: Error) -> Self {
        // The engine refuses with fixed words that start with a code.
        if let Error::InvalidInput(words) = &error {
            match words.split(':').next() {
                Some("computer_busy") => return Self::Busy,
                Some("unsupported_platform") => return Self::UnsupportedPlatform,
                Some("tool_not_available") => return Self::ToolNotListed,
                _ => {}
            }
        }
        Self::Other(error)
    }
}

/// Decided from what the engine reported at start, before anything is sent.
fn availability(info: &Value) -> Result<(), ComputerUseError> {
    let capability = &info["capabilities"]["computer_use"];
    if capability["tool"] != TOOL {
        return Err(ComputerUseError::NotAvailable);
    }
    if !capability["platform"].is_string() {
        return Err(ComputerUseError::UnsupportedPlatform);
    }
    Ok(())
}

fn enable_request(access: ComputerAccess) -> Result<Value, ComputerUseError> {
    let seconds = access.duration.as_secs();
    if access.duration.subsec_nanos() != 0 || !(60..=86400).contains(&seconds) {
        return Err(ComputerUseError::Other(Error::InvalidInput(
            "Screen access lasts a whole number of seconds, from 60 to 86400".into(),
        )));
    }
    Ok(json!({
        "action": "enable",
        "share_with_model": true,
        "allow_input": access.input,
        "duration_seconds": seconds,
        "scope": if access.for_session { "session" } else { "turn" },
    }))
}

fn status(value: &Value) -> Result<ComputerStatus, ComputerUseError> {
    let invalid = || ComputerUseError::Other(Error::Remote("Invalid computer-use status".into()));
    let enabled = value["enabled"].as_bool().ok_or_else(invalid)?;
    if enabled {
        Ok(ComputerStatus {
            enabled,
            input: value["control"].as_bool().ok_or_else(invalid)?,
            for_session: value["consent"] == "session",
            seconds_left: Some(value["remaining_seconds"].as_u64().ok_or_else(invalid)?),
            off_reason: None,
        })
    } else {
        Ok(ComputerStatus {
            enabled,
            input: false,
            for_session: false,
            seconds_left: None,
            off_reason: Some(value["reason"].as_str().unwrap_or("not_enabled").to_owned()),
        })
    }
}

/// From [`Session::computer_use`](super::Session::computer_use).
#[derive(Clone)]
pub struct ComputerUse {
    client: HarnessClient,
    session_id: String,
}
impl ComputerUse {
    pub(super) fn new(client: HarnessClient, session_id: String) -> Self {
        Self { client, session_id }
    }
    async fn control(&self, request: Value) -> Result<Value, ComputerUseError> {
        availability(self.client.info())?;
        Ok(self
            .client
            .request(
                "tool/control",
                json!({"session_id":self.session_id,"tool":TOOL,"request":request}),
            )
            .await?)
    }
    /// Grant or change screen access for this session. Call it only after a
    /// person has agreed, and say then that screenshots go to the model
    /// provider. One session holds the screen at a time.
    pub async fn enable(&self, access: ComputerAccess) -> Result<ComputerStatus, ComputerUseError> {
        let request = enable_request(access)?;
        status(&self.control(request).await?)
    }
    pub async fn status(&self) -> Result<ComputerStatus, ComputerUseError> {
        status(&self.control(json!({"action":"status"})).await?)
    }
    /// End screen access now. Harmless when it is already off. Input that was
    /// already sent cannot be undone.
    pub async fn disable(&self) -> Result<(), ComputerUseError> {
        self.control(json!({"action":"disable"})).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn availability_is_read_from_what_the_engine_reported() {
        let with = |capability: Value| json!({"capabilities":{"computer_use":capability}});
        assert_eq!(
            availability(&json!({"capabilities":{}})),
            Err(ComputerUseError::NotAvailable)
        );
        assert_eq!(
            availability(&json!({})),
            Err(ComputerUseError::NotAvailable)
        );
        assert_eq!(
            availability(&with(json!(true))),
            Err(ComputerUseError::NotAvailable)
        );
        assert_eq!(
            availability(&with(json!({"tool":"other.tool","platform":"windows"}))),
            Err(ComputerUseError::NotAvailable)
        );
        assert_eq!(
            availability(&with(json!({"tool":"computer.use","platform":null}))),
            Err(ComputerUseError::UnsupportedPlatform)
        );
        assert_eq!(
            availability(&with(json!({"tool":"computer.use","platform":"windows"}))),
            Ok(())
        );
    }
    #[test]
    fn a_grant_is_explicit_and_bounded() {
        assert_eq!(
            enable_request(ComputerAccess::view()).unwrap(),
            json!({"action":"enable","share_with_model":true,"allow_input":false,"duration_seconds":300,"scope":"turn"})
        );
        assert_eq!(
            enable_request(ComputerAccess::control().duration(Duration::from_secs(60))).unwrap(),
            json!({"action":"enable","share_with_model":true,"allow_input":true,"duration_seconds":60,"scope":"turn"})
        );
        for duration in [
            Duration::from_secs(0),
            Duration::from_secs(59),
            Duration::from_secs(86401),
            Duration::from_millis(60_500),
            Duration::MAX,
        ] {
            let error = enable_request(ComputerAccess::view().duration(duration)).unwrap_err();
            assert!(
                matches!(error, ComputerUseError::Other(Error::InvalidInput(_))),
                "{duration:?}"
            );
        }
    }
    #[test]
    fn status_and_refusals_are_typed() {
        assert_eq!(
            status(&json!({"enabled":true,"control":true,"remaining_seconds":42,"scope":"primary_display"})).unwrap(),
            ComputerStatus {
                enabled: true,
                input: true,
                for_session: false,
                seconds_left: Some(42),
                off_reason: None
            }
        );
        assert_eq!(
            status(&json!({"enabled":false,"reason":"emergency_stop"})).unwrap(),
            ComputerStatus {
                enabled: false,
                input: false,
                for_session: false,
                seconds_left: None,
                off_reason: Some("emergency_stop".into())
            }
        );
        // Access kept for the session is reported, and asked for by name.
        assert!(
            status(
                &json!({"enabled":true,"control":false,"consent":"session","remaining_seconds":9})
            )
            .unwrap()
            .for_session
        );
        assert!(
            !status(
                &json!({"enabled":true,"control":false,"consent":"turn","remaining_seconds":9})
            )
            .unwrap()
            .for_session
        );
        assert_eq!(
            enable_request(ComputerAccess::view().for_session()).unwrap()["scope"],
            "session"
        );
        // `disable` answers without a reason.
        assert_eq!(
            status(&json!({"enabled":false}))
                .unwrap()
                .off_reason
                .as_deref(),
            Some("not_enabled")
        );
        for broken in [
            json!({}),
            json!({"enabled":true}),
            json!({"enabled":"yes"}),
            json!(null),
        ] {
            assert!(matches!(
                status(&broken),
                Err(ComputerUseError::Other(Error::Remote(_)))
            ));
        }
        let refused = |words: &str| ComputerUseError::from(Error::InvalidInput(words.into()));
        assert_eq!(
            refused("computer_busy: Stop screen access in the other conversation first"),
            ComputerUseError::Busy
        );
        assert_eq!(
            refused("unsupported_platform: Computer use requires Windows"),
            ComputerUseError::UnsupportedPlatform
        );
        assert_eq!(
            refused("tool_not_available: Tool not available to this coworker"),
            ComputerUseError::ToolNotListed
        );
        assert!(matches!(
            refused("invalid_control: Expected object"),
            ComputerUseError::Other(_)
        ));
        assert!(matches!(
            ComputerUseError::from(Error::Remote("computer_busy: not a refusal".into())),
            ComputerUseError::Other(_)
        ));
        assert_eq!(
            ComputerUseError::from(Error::Closed),
            ComputerUseError::Other(Error::Closed)
        );
    }
}
