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

/// The model aimed at a program the person has not allowed. Ask them, then
/// call [`ComputerUse::answer_app`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComputerAppRequest {
    /// The program's full path. Pass it back to `answer_app`, and keep it to
    /// allow the program again later. It can hold the person's name: do not
    /// send it elsewhere.
    pub app: String,
    /// The program's file name, to show the person.
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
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
    /// Clicking and typing are refused right now, because a question waits for
    /// the person. `false` when not enabled.
    pub paused: bool,
    /// This agent is on the screen now. Several agents may have access; one
    /// uses the screen at a time.
    pub using: bool,
    /// A call of this agent waits for the screen while another agent uses it.
    pub waiting: bool,
    /// Programs the model may click and type in. Terminals and code editors are
    /// refused even when listed. Empty when not enabled.
    pub apps: Vec<String>,
    /// The program the person is being asked about. Input stays paused until
    /// `answer_app`.
    pub app_request: Option<ComputerAppRequest>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComputerUseError {
    /// This engine does not hold the computer-use tool. No request was sent.
    NotAvailable,
    /// The engine holds the tool but cannot act on this operating system.
    /// No request was sent.
    UnsupportedPlatform,
    /// Too many conversations have screen access (32). End one first.
    /// Several may have it; they use the screen one at a time.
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
            Self::Busy => f.write_str("Too many conversations have screen access; end one first"),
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

fn apps_request(mut request: Value, apps: &[String]) -> Result<Value, ComputerUseError> {
    if apps.len() > 256 || apps.iter().any(|app| app.is_empty() || app.len() > 1024) {
        return Err(ComputerUseError::Other(Error::InvalidInput(
            "apps is a list of at most 256 program paths".into(),
        )));
    }
    request["apps"] = json!(apps);
    Ok(request)
}

fn agent_request(mut request: Value, agent: &str) -> Result<Value, ComputerUseError> {
    let agent = agent.trim();
    if agent.is_empty() || agent.chars().count() > 40 || agent.chars().any(char::is_control) {
        return Err(ComputerUseError::Other(Error::InvalidInput(
            "agent is a name of at most 40 characters on one line".into(),
        )));
    }
    request["agent"] = json!(agent);
    Ok(request)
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
            paused: value["paused"] == true,
            using: value["using"] == true,
            waiting: value["waiting"] == true,
            apps: value["apps"]
                .as_array()
                .map(|apps| {
                    apps.iter()
                        .filter_map(|app| app.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default(),
            app_request: match (
                value["app_request"]["app"].as_str(),
                value["app_request"]["name"].as_str(),
            ) {
                (Some(app), Some(name)) => Some(ComputerAppRequest {
                    app: app.into(),
                    name: name.into(),
                }),
                _ => None,
            },
        })
    } else {
        Ok(ComputerStatus {
            enabled,
            input: false,
            for_session: false,
            seconds_left: None,
            off_reason: Some(value["reason"].as_str().unwrap_or("not_enabled").to_owned()),
            ..ComputerStatus::default()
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
    /// As [`enable`](Self::enable), with the programs the person allowed
    /// before, as [`ComputerAppRequest::app`] gave them. Every other program is
    /// asked for the first time the model clicks or types in it.
    pub async fn enable_with_apps(
        &self,
        access: ComputerAccess,
        apps: &[String],
    ) -> Result<ComputerStatus, ComputerUseError> {
        let request = apps_request(enable_request(access)?, apps)?;
        status(&self.control(request).await?)
    }
    /// As [`enable_with_apps`](Self::enable_with_apps), with what the person
    /// calls this agent, such as "implementer-1". The mark on the desktop
    /// names it, so the person sees who has the screen.
    pub async fn enable_as(
        &self,
        agent: &str,
        access: ComputerAccess,
        apps: &[String],
    ) -> Result<ComputerStatus, ComputerUseError> {
        let request = agent_request(apps_request(enable_request(access)?, apps)?, agent)?;
        status(&self.control(request).await?)
    }
    pub async fn status(&self) -> Result<ComputerStatus, ComputerUseError> {
        status(&self.control(json!({"action":"status"})).await?)
    }
    /// Pass on the person's answer for the program in
    /// [`ComputerStatus::app_request`]. Call it only after a person answered:
    /// the model must not be able to reach this call. A refused program is not
    /// asked for again while this access lasts.
    pub async fn answer_app(
        &self,
        app: &str,
        allow: bool,
    ) -> Result<ComputerStatus, ComputerUseError> {
        status(
            &self
                .control(json!({"action":"answer_app","app":app,"allow":allow}))
                .await?,
        )
    }
    /// Call before the application asks the person anything the model must not
    /// answer for them, such as an approval, and [`resume`](Self::resume) once
    /// they answered. In between, clicking and typing are refused for every
    /// session of this engine. Each `pause` needs its own `resume`.
    pub async fn pause(&self) -> Result<(), ComputerUseError> {
        self.control(json!({"action":"hold"})).await.map(|_| ())
    }
    /// The question from one `pause` is answered. Harmless when nothing is paused.
    pub async fn resume(&self) -> Result<(), ComputerUseError> {
        self.control(json!({"action":"release"})).await.map(|_| ())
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
                off_reason: None,
                ..ComputerStatus::default()
            }
        );
        assert_eq!(
            status(&json!({"enabled":false,"reason":"emergency_stop"})).unwrap(),
            ComputerStatus {
                enabled: false,
                input: false,
                for_session: false,
                seconds_left: None,
                off_reason: Some("emergency_stop".into()),
                ..ComputerStatus::default()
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
        // The agent's name for the mark on the desktop.
        let named = |name| agent_request(enable_request(ComputerAccess::view()).unwrap(), name);
        assert_eq!(named(" implementer-1 ").unwrap()["agent"], "implementer-1");
        for name in ["", "  ", "two\nlines", &"x".repeat(41)] {
            assert!(named(name).is_err(), "{name:?}");
        }
        // Allowed programs, the question for one more, and the pause it causes.
        let asked = status(&json!({"enabled":true,"control":true,"remaining_seconds":9,"paused":true,
            "apps":["c:\\a\\tool.exe",3],"app_request":{"app":"c:\\b\\other.exe","name":"other.exe"}}))
        .unwrap();
        assert!(asked.paused);
        assert_eq!(asked.apps, ["c:\\a\\tool.exe"]);
        assert_eq!(
            asked.app_request,
            Some(ComputerAppRequest {
                app: "c:\\b\\other.exe".into(),
                name: "other.exe".into()
            })
        );
        let plain = status(
            &json!({"enabled":true,"control":true,"remaining_seconds":9,"app_request":{"app":"x"}}),
        )
        .unwrap();
        assert!(!plain.paused && plain.apps.is_empty() && plain.app_request.is_none());
        assert_eq!(
            apps_request(
                enable_request(ComputerAccess::control()).unwrap(),
                &["c:\\a\\tool.exe".to_string()]
            )
            .unwrap()["apps"],
            json!(["c:\\a\\tool.exe"])
        );
        for apps in [
            vec![String::new()],
            vec!["a".repeat(1025)],
            vec!["a".to_string(); 257],
        ] {
            assert!(apps_request(json!({}), &apps).is_err());
        }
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
