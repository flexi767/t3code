use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// Releases kept per directory after a successful rollout.
pub const KEEP: usize = 3;

#[derive(Default, Debug)]
pub struct Pruned {
    pub removed: Vec<PathBuf>,
    pub failed: Vec<(PathBuf, String)>,
}

fn version_key(name: &str) -> Option<(Vec<u64>, &str)> {
    if !crate::valid_version(name) {
        return None;
    }
    let (base, suffix) = name.split_once('-')?;
    let mut suffix = suffix.split('.');
    let channel = suffix.next()?;
    let numbers = base
        .split('.')
        .chain(suffix)
        .map(|part| part.parse().ok())
        .collect::<Option<_>>()?;
    Some((numbers, channel))
}

/// Only the live release's pre-migration snapshot is needed for rollback.
/// backup_at publishes this file by rename after SQLite quick_check passes.
pub fn prune_backups(dir: &Path, live: &str) -> Pruned {
    let current = dir.join(live);
    let snapshot = current.join("statev2.sqlite");
    if version_key(live).is_none()
        || !dir.symlink_metadata().is_ok_and(|m| m.is_dir())
        || !current.symlink_metadata().is_ok_and(|m| m.is_dir())
        || !snapshot
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Pruned {
            failed: vec![(
                snapshot,
                "no completed live backup; kept all backups".into(),
            )],
            ..Pruned::default()
        };
    }
    prune(dir, 1, &[live])
}

/// Only discard superseded artifacts. Never race a newer staged rollout.
pub fn prune_artifacts(dir: &Path, live: &str) -> Pruned {
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir())
        || !dir.join(live).symlink_metadata().is_ok_and(|m| m.is_dir())
        || version_key(live).is_none()
    {
        return Pruned::default();
    }
    prune_matching(dir, 0, &[live], |name| {
        version_key(name) < version_key(live)
    })
}

/// Keeps the newest `keep` version-named directories in `dir` plus every `protected` version.
/// Other names, plain files and symlink targets are never touched; a removal failure is
/// recorded and the rest continue.
pub fn prune(dir: &Path, keep: usize, protected: &[&str]) -> Pruned {
    prune_matching(dir, keep, protected, |_| true)
}

fn prune_matching(
    dir: &Path,
    keep: usize,
    protected: &[&str],
    eligible: impl Fn(&str) -> bool,
) -> Pruned {
    let mut pruned = Pruned::default();
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return pruned,
        Err(error) => {
            pruned.failed.push((dir.to_path_buf(), error.to_string()));
            return pruned;
        }
    };
    let mut versions: Vec<_> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let kind = entry.file_type().ok()?;
            if !(kind.is_dir() || kind.is_symlink()) {
                return None;
            }
            let name = entry.file_name().into_string().ok()?;
            version_key(&name)?;
            Some((name, entry.path(), kind.is_symlink()))
        })
        .collect();
    versions.sort_by(|a, b| version_key(&b.0).cmp(&version_key(&a.0)));
    for (name, path, link) in versions.into_iter().skip(keep) {
        if protected.contains(&name.as_str()) || !eligible(&name) {
            continue;
        }
        // A link is unlinked, never followed.
        let result = if link {
            fs::remove_file(&path)
        } else {
            fs::remove_dir_all(&path)
        };
        match result {
            Ok(()) => pruned.removed.push(path),
            Err(error) => pruned.failed.push((path, error.to_string())),
        }
    }
    pruned
}

pub fn report(pruned: &Pruned) -> Vec<String> {
    pruned
        .removed
        .iter()
        .map(|path| format!("removed {}", path.display()))
        .chain(
            pruned.failed.iter().map(|(path, error)| {
                format!("warning: could not remove {}: {error}", path.display())
            }),
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::temporary;

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn release(dir: &Path, name: &str) {
        fs::create_dir_all(dir.join(name)).unwrap();
        fs::write(dir.join(name).join("statev2.sqlite"), name).unwrap();
    }

    #[test]
    fn artifacts_keep_the_live_release_and_pending_uploads() {
        let dir = temporary("retention-artifacts");
        let live = "1.0.0-preview.20261218.1";
        let pending = "1.0.0-preview.20261219.1";
        release(&dir, "1.0.0-preview.20261217.1");
        release(&dir, pending);
        assert!(prune_artifacts(&dir, live).removed.is_empty());
        release(&dir, live);
        assert_eq!(prune_artifacts(&dir, live).removed.len(), 1);
        assert_eq!(names(&dir), [live, pending]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_a_completed_live_backup_replaces_older_snapshots() {
        let dir = temporary("retention-backups");
        let live = "1.0.0-preview.20261218.1";
        release(&dir, "1.0.0-preview.20261216.1");
        release(&dir, "1.0.0-preview.20261217.1");
        assert!(prune_backups(&dir, live).removed.is_empty());
        fs::create_dir(dir.join(live)).unwrap();
        let db = dir.join(live).join("statev2.sqlite");
        fs::write(&db, []).unwrap();
        assert!(prune_backups(&dir, live).removed.is_empty());
        fs::remove_file(&db).unwrap();
        std::os::unix::fs::symlink(dir.join("1.0.0-preview.20261216.1/statev2.sqlite"), &db)
            .unwrap();
        assert!(prune_backups(&dir, live).removed.is_empty());
        fs::remove_file(&db).unwrap();
        release(&dir, live);
        assert_eq!(prune_backups(&dir, live).removed.len(), 2);
        assert_eq!(names(&dir), [live]);
        assert!(prune_backups(&dir, live).removed.is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn keeps_the_newest_three_by_version_order() {
        let dir = temporary("retention-order");
        for name in [
            "0.1.3-preview.20261201.9",
            "0.1.3-preview.20261201.16",
            "0.1.3-preview.20261201.10",
            "0.1.3-preview.20261130.20",
            "0.1.2-preview.20261202.1",
            "0.1.10-nightly.20261101.1",
        ] {
            release(&dir, name);
        }
        let pruned = prune(&dir, KEEP, &[]);
        assert!(pruned.failed.is_empty());
        assert_eq!(
            names(&dir),
            [
                "0.1.10-nightly.20261101.1",
                "0.1.3-preview.20261201.10",
                "0.1.3-preview.20261201.16",
            ]
        );
        assert_eq!(pruned.removed.len(), 3);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn never_removes_a_protected_version() {
        let dir = temporary("retention-protected");
        for n in 1..=6 {
            release(&dir, &format!("1.0.0-preview.20261201.{n}"));
        }
        prune(&dir, KEEP, &["1.0.0-preview.20261201.1"]);
        assert_eq!(
            names(&dir),
            [
                "1.0.0-preview.20261201.1",
                "1.0.0-preview.20261201.4",
                "1.0.0-preview.20261201.5",
                "1.0.0-preview.20261201.6",
            ]
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn touches_only_version_named_directories_and_never_follows_links() {
        let dir = temporary("retention-names");
        let outside = temporary("retention-outside");
        release(&outside, "kept");
        for n in 1..=4 {
            release(&dir, &format!("1.0.0-preview.20261201.{n}"));
        }
        std::os::unix::fs::symlink(outside.join("kept"), dir.join("0.9.0-preview.20261101.1"))
            .unwrap();
        fs::write(dir.join("0.9.0-preview.20261101.2"), "plain file").unwrap();
        fs::write(dir.join("rollout.log"), "log").unwrap();
        release(&dir, "0.9.0-preview.20261101.1.partial");
        release(&dir, ".factory-pause");

        let pruned = prune(&dir, KEEP, &[]);
        assert!(pruned.failed.is_empty());
        assert_eq!(
            names(&dir),
            [
                ".factory-pause",
                "0.9.0-preview.20261101.1.partial",
                "0.9.0-preview.20261101.2",
                "1.0.0-preview.20261201.2",
                "1.0.0-preview.20261201.3",
                "1.0.0-preview.20261201.4",
                "rollout.log",
            ]
        );
        assert_eq!(
            fs::read_to_string(outside.join("kept/statev2.sqlite")).unwrap(),
            "kept"
        );
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn a_failed_removal_is_reported_and_the_rest_continue() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temporary("retention-failure");
        for n in 1..=5 {
            release(&dir, &format!("1.0.0-preview.20261201.{n}"));
        }
        let stuck = dir.join("1.0.0-preview.20261201.1");
        fs::set_permissions(&stuck, fs::Permissions::from_mode(0o500)).unwrap();
        let pruned = prune(&dir, KEEP, &[]);
        fs::set_permissions(&stuck, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(pruned.removed, [dir.join("1.0.0-preview.20261201.2")]);
        assert_eq!(pruned.failed.len(), 1);
        assert_eq!(pruned.failed[0].0, stuck);
        assert!(report(&pruned)[1].starts_with("warning: could not remove"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_missing_directory_is_nothing_to_prune() {
        let pruned = prune(Path::new("/nonexistent/t3-retention"), KEEP, &[]);
        assert!(pruned.removed.is_empty() && pruned.failed.is_empty());
    }
}
