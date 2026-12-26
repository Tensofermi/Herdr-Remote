//! Optional Linux launch directories for the three fixed wrappers. These travel
//! as JSON data on SSH stdin, not as command strings or Herdr executable paths.
#[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct WorkDirs {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub cx: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub cc: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub gm: String,
}

impl WorkDirs {
    pub(crate) fn validate(&self) -> Result<(), String> {
        for value in [&self.cx, &self.cc, &self.gm] {
            if value.is_empty() {
                continue;
            }
            let valid = value.len() <= 768
                && value
                    .strip_prefix("~/")
                    .or_else(|| value.strip_prefix('/'))
                    .is_some_and(|path| {
                        path.split('/').all(|part| {
                            !matches!(part, "" | "." | "..")
                                && part.trim() == part
                                && part.len() <= 255
                                && part
                                    .chars()
                                    .all(|c| c.is_alphanumeric() || " ._-".contains(c))
                        })
                    });
            if !valid {
                return Err("助手工作目录无效，请填写以 ~/ 或 / 开头的 Linux 目录".into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_profiles_remain_empty_and_paths_are_unambiguous() {
        let defaults: crate::Profile =
            serde_json::from_str(r#"{"host":"example.org","user":"demo","port":22}"#).unwrap();
        assert_eq!(
            serde_json::to_value(defaults.work_dirs).unwrap(),
            serde_json::json!({})
        );
        for good in [
            "",
            "~/Codex",
            "~/项目 A/源代码",
            "/srv/project-1.0",
            "~/.local/repos",
        ] {
            let paths = WorkDirs {
                cc: good.into(),
                ..Default::default()
            };
            assert!(paths.validate().is_ok());
        }
        for bad in [
            "~",
            "/",
            "~/",
            "project",
            "~root/repo",
            "~/a//b",
            "~/a/../b",
            "/a/.",
            "/tmp/shell;",
            "/tmp/$HOME",
            "~/a\nb",
            "/tmp/ x",
            "/tmp/\u{202e}name",
            "/tmp/",
            "/x|y",
            "/x\\y",
            &format!("/{}", "试".repeat(86)),
        ] {
            let paths = WorkDirs {
                gm: bad.into(),
                ..Default::default()
            };
            assert!(paths.validate().is_err(), "{bad:?}");
        }
        assert!(serde_json::from_str::<WorkDirs>(r#"{"other":"~/a"}"#).is_err());
    }
}
