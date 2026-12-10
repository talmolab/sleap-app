//! The branches each package's Dev channel can install from.
//!
//! Read from the Git "info/refs" listing rather than the GitHub API: one
//! request returns every branch with its newest commit, it needs no `git` on
//! the user's computer, and it doesn't count against the API's limit of 60
//! requests an hour per IP address.
//!
//! `sleap-nn` and `sleap-connect` install from source, so any branch works.
//! SLEAP itself needs an installer, so only the branches build-dev.yml has
//! published a dev release for are listed (see [`dev_release_tag`]).

use std::time::Duration;

use serde::Serialize;

/// The branch the Dev channel follows unless another one is chosen.
pub const DEFAULT_BRANCH: &str = "main";

const TIMEOUT: Duration = Duration::from_secs(20);

/// A branch and the newest commit on it (for SLEAP: the commit last built).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevBranch {
    pub name: String,
    pub commit: String,
}

/// Whether `name` is a branch name the app accepts. Stricter than Git, so a
/// name can go into a URL as it is. build-dev.yml applies the same rule.
pub fn is_valid_branch(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 200
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
        && name
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with(['.', '-']))
        && !name.contains("..")
}

/// The rolling release build-dev.yml publishes a branch's dev build to.
pub fn dev_release_tag(branch: &str) -> String {
    if branch == DEFAULT_BRANCH {
        "dev".to_string()
    } else {
        format!("dev-{branch}")
    }
}

/// The branch whose dev build a release tag holds, if it is a dev release.
fn branch_of_dev_tag(tag: &str) -> Option<&str> {
    match tag {
        "dev" => Some(DEFAULT_BRANCH),
        _ => tag.strip_prefix("dev-"),
    }
}

/// `(commit, ref name)` pairs of a Git "info/refs" response, which is a list of
/// lines that each start with their own length as four hex digits.
fn parse_refs(body: &[u8]) -> Vec<(String, String)> {
    let mut refs = Vec::new();
    let mut rest = body;
    while rest.len() >= 4 {
        let Some(len) = std::str::from_utf8(&rest[..4])
            .ok()
            .and_then(|s| usize::from_str_radix(s, 16).ok())
        else {
            break;
        };
        if len < 4 {
            rest = &rest[4..]; // a separator, with no content
            continue;
        }
        if len > rest.len() {
            break;
        }
        let line = String::from_utf8_lossy(&rest[4..len]);
        rest = &rest[len..];
        // The first ref also carries the server's capabilities, after a NUL.
        let line = line.split('\0').next().unwrap_or_default().trim_end();
        if let Some((commit, name)) = line.split_once(' ') {
            if commit.len() == 40 && commit.bytes().all(|b| b.is_ascii_hexdigit()) {
                refs.push((commit.to_string(), name.to_string()));
            }
        }
    }
    refs
}

/// The branches to offer for `repo`, `main` first.
fn branches_from_refs(repo: &str, refs: Vec<(String, String)>) -> Vec<DevBranch> {
    let mut branches: Vec<DevBranch> = refs
        .into_iter()
        .filter_map(|(commit, name)| {
            let branch = if repo == "sleap-app" {
                branch_of_dev_tag(name.strip_prefix("refs/tags/")?)?
            } else {
                name.strip_prefix("refs/heads/")?
            };
            is_valid_branch(branch).then(|| DevBranch {
                name: branch.to_string(),
                commit,
            })
        })
        .collect();
    branches.sort_by(|a, b| {
        (a.name != DEFAULT_BRANCH, &a.name).cmp(&(b.name != DEFAULT_BRANCH, &b.name))
    });
    branches
}

/// The branches the Dev channel of `repo` can install from.
#[tauri::command]
pub async fn list_dev_branches(repo: String) -> Result<Vec<DevBranch>, String> {
    if !matches!(repo.as_str(), "sleap-app" | "sleap-nn" | "sleap-connect") {
        return Err(format!("unknown repository: {repo}"));
    }
    let body = reqwest::Client::builder()
        .user_agent("sleap-app")
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?
        .get(format!(
            "https://github.com/talmolab/{repo}.git/info/refs?service=git-upload-pack"
        ))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .bytes()
        .await
        .map_err(|e| e.to_string())?;
    let branches = branches_from_refs(&repo, parse_refs(&body));
    if branches.is_empty() {
        return Err(format!("GitHub listed no branches for {repo}"));
    }
    Ok(branches)
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn pkt(line: &str) -> String {
        format!("{:04x}{line}", line.len() + 4)
    }

    fn body() -> Vec<u8> {
        [
            pkt("# service=git-upload-pack\n"),
            "0000".to_string(),
            pkt(&format!("{A} HEAD\0multi_ack symref=HEAD:refs/heads/main\n")),
            pkt(&format!("{B} refs/heads/feat/x\n")),
            pkt(&format!("{A} refs/heads/a#b\n")),
            pkt(&format!("{A} refs/heads/main\n")),
            pkt(&format!("{A} refs/pull/1/head\n")),
            pkt(&format!("{A} refs/tags/dev\n")),
            pkt(&format!("{B} refs/tags/dev-release/0.2\n")),
            pkt(&format!("{B} refs/tags/v0.1.0\n")),
            "0000".to_string(),
        ]
        .concat()
        .into_bytes()
    }

    fn names(repo: &str) -> Vec<(String, String)> {
        branches_from_refs(repo, parse_refs(&body()))
            .into_iter()
            .map(|b| (b.name, b.commit))
            .collect()
    }

    #[test]
    fn packages_list_their_branches_with_main_first() {
        assert_eq!(
            names("sleap-nn"),
            [("main".into(), A.into()), ("feat/x".into(), B.into())]
        );
    }

    #[test]
    fn the_app_lists_only_branches_with_a_dev_release() {
        assert_eq!(
            names("sleap-app"),
            [("main".into(), A.into()), ("release/0.2".into(), B.into())]
        );
    }

    #[test]
    fn a_truncated_response_keeps_what_arrived() {
        let full = body();
        assert!(parse_refs(&full[..full.len() - 20]).len() < parse_refs(&full).len());
        assert!(parse_refs(b"").is_empty());
        assert!(parse_refs(b"<html>").is_empty());
    }

    #[test]
    fn release_tags_round_trip() {
        for branch in ["main", "release/0.2", "feat/dev-x"] {
            assert_eq!(branch_of_dev_tag(&dev_release_tag(branch)), Some(branch));
        }
        assert_eq!(branch_of_dev_tag("v0.1.0"), None);
    }

    #[test]
    fn branch_names_that_could_change_a_url_are_refused() {
        for ok in ["main", "release/0.2", "claude/fix_a-b"] {
            assert!(is_valid_branch(ok), "{ok}");
        }
        for bad in [
            "", "../x", "a/../b", "/a", "a/", "a//b", "a b", "a?b", "a#b", "a%2fb", "-a", ".a", "x^{}",
        ] {
            assert!(!is_valid_branch(bad), "{bad}");
        }
    }
}
