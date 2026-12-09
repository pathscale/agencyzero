//! Detecting the installed agent CLIs, via `agent-abstraction` rather than a
//! fixture.
//!
//! Two questions per agent, and they fail independently: is the binary there and
//! what version (`Probe`), and is it logged in (`AuthStatus`). Keeping them apart
//! is what lets Settings distinguish "not installed" from "installed but signed
//! out", which are different problems with different fixes.

use agency_proxy_protocol::ProviderStatus;
use agent_abstraction::Agent;
use serde::{Deserialize, Serialize};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// Where the last probe is cached in the store.
pub const KEY: &str = "agents";

/// Every agent this build can drive.
pub const AGENTS: [Agent; 5] = [
    Agent::Claude,
    Agent::ClaudeApi,
    Agent::Codex,
    Agent::Copilot,
    Agent::Grok,
];

/// Add conventional GUI-invisible agent executable directories to `PATH`.
///
/// GUI launches do not necessarily inherit the interactive shell's startup
/// files. Claude's native installer uses `$HOME/.local/bin`; a common npm
/// setup uses `$HOME/.npm-global/bin`; Volta uses `$HOME/.volta/bin`; and cmux
/// bundles provider CLIs inside its application resources. Appending preserves
/// the user's explicit shell ordering while making those fallbacks visible.
pub(crate) fn with_user_local_bin(path: &OsStr, home: Option<&Path>) -> OsString {
    let mut entries: Vec<PathBuf> = std::env::split_paths(path).collect();
    let mut candidates = Vec::new();
    if let Some(home) = home {
        candidates.extend([
            home.join(".local/bin"),
            home.join(".cargo/bin"),
            home.join(".npm-global/bin"),
            home.join(".volta/bin"),
        ]);
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin"));
        candidates.push(PathBuf::from("/usr/local/bin"));
        candidates.push(PathBuf::from(
            "/Applications/cmux.app/Contents/Resources/bin",
        ));
    }
    for candidate in candidates {
        if !entries.contains(&candidate) {
            entries.push(candidate);
        }
    }
    std::env::join_paths(entries).unwrap_or_else(|_| path.to_os_string())
}

/// Resolve an executable name across the process `PATH`.
pub fn binary_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .map(|directory| directory.join(name))
        .find(|candidate| is_executable(candidate))
}

/// Resolve the executable the selected provider adapter will spawn.
///
/// This is intentionally cheaper than [`Probe::run`]: prompt submission needs
/// a synchronous preflight, not another version and authentication subprocess
/// on every turn. The full probe still owns Settings and onboarding status.
pub fn executable_path(agent: Agent) -> Option<PathBuf> {
    binary_on_path(agent.bin())
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    path.metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// Refuse before a prompt or project row is persisted when no process can be
/// started to answer it.
pub fn require_executable(agent: Agent) -> Result<PathBuf, String> {
    executable_path(agent).ok_or_else(|| {
        format!(
            "{} is not installed or is not visible on PATH. Install it, then open Settings and run the agent checks again.",
            agent.bin()
        )
    })
}

/// One agent's detected state, in the shape the webview expects.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusDto {
    pub agent: Agent,
    /// `connected` | `outdated` | `logged_out` | `missing`.
    pub state: String,
    /// As the CLI reports it, or `None` when it could not be asked.
    pub version: Option<String>,
    /// The release the crate's mappings were verified against.
    pub min_version: String,
    /// Short capability chips: fork, session id, thread id, events.
    pub caps: Vec<String>,
    /// Machine-readable capabilities for controls whose behavior depends on
    /// what the provider can actually do.
    pub capabilities: ProviderCapabilitiesDto,
    pub checked_at: String,
    /// The CLI's own wording, so Settings can explain rather than just colour a
    /// dot. Empty when there is nothing useful to say.
    pub detail: String,
    /// How it is authenticated, in its own words: `claude.ai`, `ChatGPT`, an API
    /// key. `None` when the agent did not say.
    pub auth_method: Option<String>,
    /// The account and plan, where reported.
    pub account: Option<String>,
    pub plan: Option<String>,
    /// The command that resolves a missing login, for the `logged_out` case.
    pub login_hint: String,
}

/// Stable wire shape for [`agent_abstraction::Caps`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilitiesDto {
    pub session: bool,
    pub fork: bool,
    pub events: bool,
    pub native_system: bool,
    pub commands: bool,
    pub live_follow_up: bool,
    pub approvals: bool,
}

/// Probe every agent concurrently.
///
/// Concurrent because each probe spawns a process and waits on `--version` plus
/// an auth check; run in series, four agents make Settings visibly slow to
/// open.
pub async fn detect_all(
    proxy: &crate::agent_proxy::AgencyProxy,
) -> Result<Vec<AgentStatusDto>, String> {
    let mut statuses: Vec<AgentStatusDto> = proxy
        .probe_providers()
        .await?
        .into_iter()
        .filter_map(status_from_proxy)
        .collect();
    for agent in AGENTS {
        if statuses.iter().any(|status| status.agent == agent) {
            continue;
        }
        if let Some(status) = status_from_proxy(ProviderStatus {
            provider: match agent {
                Agent::Claude => "claude",
                Agent::ClaudeApi => "claude-api",
                Agent::Gemini => "gemini",
                Agent::Codex => "codex",
                Agent::Copilot => "copilot",
                Agent::Grok => "grok",
            }
            .into(),
            installed: false,
            version: None,
            outdated: false,
            auth_state: "unknown".into(),
            detail: String::new(),
            auth_method: None,
            account: None,
            plan: None,
            login_hint: String::new(),
            models: Vec::new(),
        }) {
            statuses.push(status);
        }
    }
    Ok(statuses)
}

fn status_from_proxy(status: ProviderStatus) -> Option<AgentStatusDto> {
    let agent = match status.provider.as_str() {
        "claude" => Agent::Claude,
        "claude-api" => Agent::ClaudeApi,
        "codex" => Agent::Codex,
        "copilot" => Agent::Copilot,
        "grok" => Agent::Grok,
        _ => return None,
    };
    let checked_at = chrono::Utc::now().to_rfc3339();
    let caps = describe_caps(agent);
    let capabilities = provider_capabilities(agent);
    let min_version = crate::models::verified_against(agent);

    if !status.installed {
        return Some(AgentStatusDto {
            agent,
            state: "missing".into(),
            version: None,
            min_version,
            caps,
            capabilities,
            checked_at,
            detail: agent.install_hint().to_string(),
            auth_method: None,
            account: None,
            plan: None,
            login_hint: String::new(),
        });
    }
    let state = if status.auth_state == "logged_out" {
        "logged_out"
    } else if status.outdated {
        "outdated"
    } else {
        "connected"
    };
    Some(AgentStatusDto {
        agent,
        state: state.into(),
        version: status.version,
        min_version,
        caps,
        capabilities,
        checked_at,
        detail: status.detail,
        auth_method: status.auth_method,
        account: status.account,
        plan: status.plan,
        login_hint: status.login_hint,
    })
}

fn provider_capabilities(agent: Agent) -> ProviderCapabilitiesDto {
    use agent_abstraction::SessionSupport;

    let caps = agent.caps();
    ProviderCapabilitiesDto {
        session: !matches!(caps.session, SessionSupport::None),
        fork: caps.fork,
        events: caps.events,
        native_system: caps.native_system,
        commands: caps.commands,
        live_follow_up: caps.live_follow_up,
        approvals: caps.approvals,
    }
}

/// The capability chips Settings shows, phrased for a reader rather than as
/// enum names.
fn describe_caps(agent: Agent) -> Vec<String> {
    use agent_abstraction::SessionSupport;
    let caps = agent.caps();
    let mut chips = Vec::new();
    match caps.session {
        SessionSupport::Minted => chips.push("session id".to_string()),
        SessionSupport::Printed => chips.push("thread id".to_string()),
        _ => {}
    }
    if caps.fork {
        chips.push("fork".into());
    }
    if caps.events {
        chips.push("events".into());
    }
    chips
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_local_bin_is_searchable_without_overriding_shell_order() {
        let home = Path::new("/Users/example");
        let amended = with_user_local_bin(OsStr::new("/opt/homebrew/bin:/usr/bin"), Some(home));
        let entries: Vec<_> = std::env::split_paths(&amended).collect();
        assert_eq!(entries[0], Path::new("/opt/homebrew/bin"));
        assert_eq!(entries[1], Path::new("/usr/bin"));
        assert_eq!(entries[2], home.join(".local/bin"));
        assert_eq!(entries[3], home.join(".npm-global/bin"));
        assert_eq!(entries[4], home.join(".volta/bin"));
        #[cfg(target_os = "macos")]
        {
            assert_eq!(entries[5], Path::new("/usr/local/bin"));
            assert_eq!(
                entries[6],
                Path::new("/Applications/cmux.app/Contents/Resources/bin")
            );
        }
    }

    /// The dedup in the test above hides the macOS candidates: its input PATH
    /// already contains `/opt/homebrew/bin`, so the appended copy is dropped
    /// and the indices line up whatever order the candidates are pushed in.
    /// Start from a PATH holding none of them so the order is actually read.
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_candidates_are_appended_in_order() {
        let amended = with_user_local_bin(OsStr::new("/usr/bin"), None);
        let entries: Vec<_> = std::env::split_paths(&amended).collect();
        assert_eq!(entries[0], Path::new("/usr/bin"));
        assert_eq!(entries[1], Path::new("/opt/homebrew/bin"));
        assert_eq!(entries[2], Path::new("/usr/local/bin"));
        assert_eq!(
            entries[3],
            Path::new("/Applications/cmux.app/Contents/Resources/bin")
        );
    }

    #[test]
    fn user_local_bin_is_not_duplicated() {
        let home = Path::new("/Users/example");
        let amended =
            with_user_local_bin(OsStr::new("/Users/example/.local/bin:/usr/bin"), Some(home));
        let entries: Vec<_> = std::env::split_paths(&amended).collect();
        assert_eq!(entries[0], home.join(".local/bin"));
        assert_eq!(entries[1], PathBuf::from("/usr/bin"));
        assert_eq!(entries[2], home.join(".npm-global/bin"));
        assert_eq!(entries[3], home.join(".volta/bin"));
    }

    /// Every agent must produce a state the UI knows how to colour, whatever is
    /// or is not installed on the machine running the test.
    #[test]
    fn every_proxy_status_maps_to_a_renderable_state() {
        let known = ["connected", "outdated", "logged_out", "missing"];
        for (provider, installed, outdated, auth_state) in [
            ("claude", true, false, "logged_in"),
            ("codex", true, true, "logged_in"),
            ("copilot", false, false, "unknown"),
            ("grok", true, false, "logged_in"),
        ] {
            let status = status_from_proxy(ProviderStatus {
                provider: provider.into(),
                installed,
                version: installed.then(|| "1.0.0".into()),
                outdated,
                auth_state: auth_state.into(),
                detail: String::new(),
                auth_method: None,
                account: None,
                plan: None,
                login_hint: String::new(),
            })
            .expect("known provider maps");
            assert!(
                known.contains(&status.state.as_str()),
                "{:?} reported an unrenderable state {:?}",
                status.agent,
                status.state
            );
            assert!(
                !status.min_version.is_empty(),
                "{:?} should say what it was verified against",
                status.agent
            );
        }
    }

    /// A missing binary is not a signed-out one. Reporting `logged_out` would
    /// point someone at a login command for a CLI they have not installed.
    #[test]
    fn a_missing_agent_never_reports_as_logged_out() {
        let status = status_from_proxy(ProviderStatus {
            provider: "claude".into(),
            installed: false,
            version: Some("impossible".into()),
            outdated: false,
            auth_state: "logged_out".into(),
            detail: String::new(),
            auth_method: None,
            account: None,
            plan: None,
            login_hint: String::new(),
            models: Vec::new(),
        })
        .expect("known provider maps");
        assert_eq!(status.state, "missing");
        assert!(status.version.is_none());
    }

    #[test]
    fn caps_describe_claudes_fork_support() {
        let claude = describe_caps(Agent::Claude);
        assert!(
            claude.iter().any(|c| c == "fork"),
            "fork is Claude's distinguishing capability: {claude:?}"
        );
    }

    #[test]
    fn structured_caps_distinguish_interactive_providers() {
        let claude = provider_capabilities(Agent::Claude);
        let codex = provider_capabilities(Agent::Codex);
        let grok = provider_capabilities(Agent::Grok);
        assert!(claude.live_follow_up);
        assert!(claude.approvals);
        assert!(claude.commands);
        assert!(codex.live_follow_up);
        assert!(codex.approvals);
        assert!(!codex.commands);
        assert!(grok.live_follow_up);
        assert!(grok.approvals);
        assert!(grok.commands);
        assert!(grok.fork);
    }
}
