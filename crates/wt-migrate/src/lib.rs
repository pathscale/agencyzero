//! Carrying a store forward when a table's columns change.
//!
//! # Why anything is needed
//!
//! WorkTable persists rows with rkyv, positionally, and nothing on disk records
//! which columns produced them. A table whose columns change reads every
//! existing row through the *new* layout, and rkyv obliges. Nothing errors. The
//! table opens cleanly and every field has shifted by one:
//!
//! ```text
//! id:         "ment)\0\0\0"          <- debris
//! project_id: "item-03fd09c6-..."    <- the real id
//! title:      "proj-846b5542-..."    <- the real project_id
//! status:     "Reflect PR merge..."  <- the real title
//! ```
//!
//! Real output, from this repository's `project_item` on 2026-08-01, after a
//! `reference` column was added and the fingerprint was not.
//!
//! The fingerprint catches that, and the recovery was to move the whole store
//! aside and start clean: safe, and it costs every project, transcript, task log
//! and item over one changed column.
//!
//! # What happens instead
//!
//! A changed table is **migrated**, row by row, through
//! [`worktable::migration_engine`]. Every other table is copied across
//! untouched, which is correct because an unchanged column list means the rows
//! are still exactly readable.
//!
//! Which tables are unchanged is not a hand-maintained list. The schema
//! fingerprint is already a per-table column list, so the stored one and the
//! current one are diffed: identical entry, copy it. That way a future column
//! change is handled without editing this file, and a table nobody thought
//! about cannot be silently dropped.
//!
//! # Source and target are different directories
//!
//! The source is only read, so a run that fails partway leaves the only copy of
//! the data intact and there is nothing to undo. The caller keeps the source
//! until it is satisfied with the target.
//!
//! Migration needed worktable 0.9.3: `worktable_version!` would not compile for
//! a `String` primary key before it, and every table here has one.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

// The app's own fingerprint, included rather than copied: a second copy of this
// string would defeat the point of having one.
#[path = "../../../apps/gui/src/db/fingerprint.rs"]
#[allow(
    dead_code,
    reason = "the app uses check_schema; this crate wants only the string"
)]
mod fingerprint;
pub use fingerprint::{FINGERPRINT_KEY, SCHEMA_FINGERPRINT as CURRENT_FINGERPRINT};

use worktable::migration::Migration;
use worktable::prelude::*;
use worktable::{migration_engine, worktable};

/// Result of rebuilding a task log through its surviving project index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskLogRecoveryReport {
    pub rows: usize,
    pub projects: usize,
}

#[cfg(test)]
mod profile_repair_tests {
    use super::*;
    use app_schema::kv::{KvPersistenceEngine, KvWorkTable};
    use app_schema::message::{MessagePersistenceEngine, MessageRow, MessageWorkTable};

    async fn open_messages(dir: &Path) -> MessageWorkTable {
        let config = DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            MessageWorkTable::name_snake_case(),
            MessageWorkTable::version(),
        );
        let engine = MessagePersistenceEngine::new(config).await.unwrap();
        MessageWorkTable::load(engine).await.unwrap()
    }

    fn message(id: &str, project: &str, at: &str) -> MessageRow {
        MessageRow {
            id: id.into(),
            project_id: project.into(),
            item_id: String::new(),
            author: "user".into(),
            agent: "codex".into(),
            moderation: String::new(),
            model: "gpt-test".into(),
            permission: "auto".into(),
            usage: String::new(),
            stop: "completed".into(),
            exit_code: 0,
            body: id.into(),
            created_at: at.into(),
        }
    }

    #[test]
    fn message_window_merge_is_bounded_verified_and_idempotent() {
        nagoya::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let source = temp.path().join("source");
            let target = temp.path().join("target");
            let source_table = open_messages(&source).await;
            for row in [
                message("before", "project", "2026-08-09T20:01:59+00:00"),
                message("wanted", "project", "2026-08-09T20:02:00+00:00"),
                message("other-project", "other", "2026-08-09T20:03:00+00:00"),
                message("after", "project", "2026-08-09T20:20:00+00:00"),
            ] {
                source_table.insert(row).await.unwrap();
            }
            source_table.wait_for_ops().await.unwrap();
            source_table.close().await.unwrap();

            let report = merge_message_window(
                &source,
                &target,
                "project",
                "2026-08-09T20:02:00+00:00",
                "2026-08-09T20:20:00+00:00",
            )
            .await
            .unwrap();
            assert_eq!(
                report,
                MessageMergeReport {
                    candidates: 1,
                    inserted: 1,
                    already_present: 0,
                }
            );
            let repeated = merge_message_window(
                &source,
                &target,
                "project",
                "2026-08-09T20:02:00+00:00",
                "2026-08-09T20:20:00+00:00",
            )
            .await
            .unwrap();
            assert_eq!(repeated.inserted, 0);
            assert_eq!(repeated.already_present, 1);
        });
    }

    #[test]
    fn session_restore_refuses_to_replace_a_different_live_pointer() {
        nagoya::block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let target = temp.path().join("target");
            restore_provider_session(&target, "project", "codex", "recovered")
                .await
                .unwrap();
            restore_provider_session(&target, "project", "codex", "recovered")
                .await
                .unwrap();
            let error = restore_provider_session(&target, "project", "codex", "different")
                .await
                .unwrap_err();
            assert!(error.to_string().contains("another nonempty session"));

            let config = DiskConfig::new_with_table_name(
                target.to_string_lossy().into_owned(),
                KvWorkTable::name_snake_case(),
                KvWorkTable::version(),
            );
            let engine = KvPersistenceEngine::new(config).await.unwrap();
            let table = KvWorkTable::load(engine).await.unwrap();
            let row = table
                .select_all()
                .execute()
                .unwrap()
                .into_iter()
                .find(|row| row.key == "session:codex:project")
                .unwrap();
            assert_eq!(row.value, "recovered");
        });
    }
}

/// Result of rebuilding a transcript through its surviving primary index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MessageRecoveryReport {
    pub rows: usize,
    pub projects: usize,
}

/// Result of merging an explicitly bounded transcript window into a store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MessageMergeReport {
    pub candidates: usize,
    pub inserted: usize,
    pub already_present: usize,
}

/// Result of rebuilding pull requests through their surviving primary index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PullRequestRecoveryReport {
    pub rows: usize,
    pub projects: usize,
}

/// Result of rebuilding pull requests while omitting rows whose indexed bytes
/// no longer validate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestSalvageReport {
    pub rows: usize,
    pub projects: usize,
    pub skipped: Vec<String>,
}

/// What an item-index salvage recovered, and what it could not.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ItemSalvageReport {
    pub rows: usize,
    pub projects: usize,
    pub skipped: Vec<String>,
}

/// `project_item` as it shipped before `reference` was added.
///
/// `worktable_version!` rather than `worktable!`: a historical shape exists to
/// be read once, in order, and dropped. The table *name* is what ties the two
/// together on disk, so this keeps `ProjectItem` and differs only by version.
mod v1 {
    use worktable::prelude::*;
    use worktable::worktable_version;

    worktable_version!(
        name: ProjectItem,
        version: 1,
        columns: {
            id: String primary_key,
            project_id: String,
            title: String,
            status: String,
            position: u32,
        },
        indexes: {
            project_idx: project_id,
        },
    );
}

/// `project_item` as it shipped before `priority` was added.
mod v2 {
    use worktable::prelude::*;
    use worktable::worktable_version;

    worktable_version!(
        name: ProjectItem,
        version: 2,
        columns: {
            id: String primary_key,
            project_id: String,
            title: String,
            status: String,
            position: u32,
            reference: String,
        },
        indexes: {
            project_idx: project_id,
        },
    );
}

// The current shape, restated so the engine has a target. It must match
// `apps/gui/src/db/schema/project_item.rs`, and `the_target_matches_the_app`
// asserts that rather than trusting whoever edits one of them next.
worktable!(
    name: ProjectItem,
    version: 3,
    persist: true,
    columns: {
        id: String primary_key,
        project_id: String,
        title: String,
        status: String,
        position: u32,
        reference: String,
        priority: u8,
    },
    indexes: {
        project_idx: project_id,
    },
);

// `task_log` restated for `rebuild_task_log`, column for column against
// `apps/gui/src/db/schema/task_log.rs`; `the_task_log_matches_the_app` holds
// the two together. Same shape, not a migration: the rebuild exists to launder
// a table's internal page accounting, not its rows.
worktable!(
    name: TaskLog,
    persist: true,
    columns: {
        id: String primary_key,
        tool_call_id: String,
        project_id: String,
        item_id: String,
        label: String,
        tool: String,
        ok: i64,
        output: String,
        duration_ms: i64,
        exit_code: i64,
        finished_at: String,
    },
    indexes: {
        project_idx: project_id,
    },
);

/// Nothing outside a row is needed to carry one forward, so far. A later
/// migration that needs a key, a clock or a lookup puts it here.
#[derive(Debug, Default)]
pub struct Context;

pub struct Migrator;

// The engine walks the versions in order, so each step carries a row one
// shape forward: v1 to v2 adds `reference`, v2 to current adds `priority`.
impl Migration<v1::ProjectItemRow, v2::ProjectItemRow> for Migrator {
    type Context = Context;

    fn migrate(row: v1::ProjectItemRow, _ctx: &Self::Context) -> v2::ProjectItemRow {
        v2::ProjectItemRow {
            id: row.id,
            project_id: row.project_id,
            title: row.title,
            status: row.status,
            position: row.position,
            /*
             * Empty, not a guess. `reference` holds the pull request an item
             * shipped as, and a row written before the column existed shipped
             * as nothing. Inventing a number would put a link in the UI that
             * goes somewhere real and wrong.
             */
            reference: String::new(),
        }
    }
}

impl Migration<v2::ProjectItemRow, ProjectItemRow> for Migrator {
    type Context = Context;

    fn migrate(row: v2::ProjectItemRow, _ctx: &Self::Context) -> ProjectItemRow {
        ProjectItemRow {
            id: row.id,
            project_id: row.project_id,
            title: row.title,
            status: row.status,
            position: row.position,
            reference: row.reference,
            /*
             * Normal, which is the only honest answer. Priority says how much
             * an item matters relative to its neighbours, and a store written
             * before the column existed holds no evidence either way.
             * Promoting rows by position would invent an ordering the owner
             * never expressed.
             */
            priority: NORMAL_PRIORITY,
        }
    }
}

/// What an unprioritised item carries. Restated from `projects.rs` rather than
/// imported: `wt-migrate` does not depend on the app, deliberately, so that a
/// migration keeps compiling when the app moves on.
const NORMAL_PRIORITY: u8 = 0;

migration_engine!(
    migration: Migrator,
    current: ProjectItemWorkTable,
    ctx: Context,
    version_tables: {
        1 => v1::ProjectItemWorkTable,
        2 => v2::ProjectItemWorkTable,
    },
);

/// Tables this crate knows how to migrate, by directory name.
///
/// Anything else with a changed column list is left behind rather than
/// guessed at, and [`Report::reset`] says so out loud.
const MIGRATABLE: [&str; 1] = ["project_item"];

/// Why the store lock could not be taken.
#[derive(Debug)]
pub enum StoreLockError {
    /// Another live process owns the advisory lock. The optional owner text is
    /// diagnostic metadata written by recent AgencyZero and `wt-migrate`
    /// builds; the kernel lock, never this text, is the source of truth.
    Busy {
        store: std::path::PathBuf,
        lock: std::path::PathBuf,
        owner: Option<String>,
    },
    /// The lock could not be created, opened, or operated for another reason.
    Unavailable(String),
}

impl StoreLockError {
    /// True only for a normal single-writer collision. GUI startup treats this
    /// as an already-open profile and exits cleanly; filesystem failures remain
    /// real startup errors.
    #[must_use]
    pub const fn is_busy(&self) -> bool {
        matches!(self, Self::Busy { .. })
    }
}

impl std::fmt::Display for StoreLockError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy { store, lock, owner } => {
                write!(
                    formatter,
                    "another process holds the store at {store:?} (lock {lock:?}). The store is \
                     single-writer: close the other AgencyZero instance or migration tool first"
                )?;
                if let Some(owner) = owner {
                    write!(formatter, "; lock owner reports {owner}")?;
                }
                Ok(())
            }
            Self::Unavailable(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for StoreLockError {}

fn lock_owner() -> String {
    let executable = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "unknown".into());
    format!("pid={} executable={executable}", std::process::id())
}

/// Take the store's exclusive advisory lock, or say who cannot.
///
/// The single-writer rule used to live in prose; on 2026-08-01 a second
/// process wrote table files the running GUI already had open and the store
/// was corrupted into a bus error. The lock is a sibling file (`db.lock`
/// beside `db`), `flock(LOCK_EX | LOCK_NB)`: advisory, cheap, released by the
/// OS however the process dies, so a crash can never wedge the next launch.
/// Every tool that opens the store for writing takes it; wt-migrate does.
///
/// # Errors
/// A typed busy result when another process holds it, or an unavailable result
/// when the lock file cannot be created or operated at all.
pub fn lock_store(store: &std::path::Path) -> Result<std::fs::File, StoreLockError> {
    use std::io::{Seek, Write};
    use std::os::fd::AsRawFd;

    /*
     * Appended, not `with_extension`, which replaces everything after the last
     * dot. `db`, `db.next-<stamp>` and `db.pre-migration-<stamp>` all reduced
     * to the single path `db.lock`, so the lock guarded a name rather than a
     * store. Two consequences, both real: `salvage-items db.pre-migration-X db`
     * took the same lock twice in one process and always failed, since flock
     * conflicts across open file descriptions even within a process; and
     * recovering from a kept backup was refused whenever the GUI was open,
     * naming a store the command was not touching.
     *
     * Appending keeps `db` on `db.lock`, which is the file the GUI holds, so
     * the one collision that matters still works.
     */
    let mut lock_name = store.as_os_str().to_os_string();
    lock_name.push(".lock");
    let lock_path = std::path::PathBuf::from(lock_name);
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            StoreLockError::Unavailable(format!(
                "could not create {parent:?} for the store lock: {error}"
            ))
        })?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|error| {
            StoreLockError::Unavailable(format!(
                "could not open the store lock {lock_path:?}: {error}"
            ))
        })?;

    // Safety: a valid fd from the file just opened; flock takes no pointers.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EWOULDBLOCK) {
            let owner = std::fs::read_to_string(&lock_path)
                .ok()
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty());
            return Err(StoreLockError::Busy {
                store: store.to_path_buf(),
                lock: lock_path,
                owner,
            });
        }
        return Err(StoreLockError::Unavailable(format!(
            "could not lock the store at {store:?} with {lock_path:?}: {error}"
        )));
    }

    // The advisory lock is the authority. This short record only makes a
    // collision actionable in logs and shell probes, instead of leaving an
    // empty lock file that cannot say which live process owns it.
    file.set_len(0).map_err(|error| {
        StoreLockError::Unavailable(format!(
            "could not clear store lock metadata at {lock_path:?}: {error}"
        ))
    })?;
    file.rewind().map_err(|error| {
        StoreLockError::Unavailable(format!(
            "could not seek store lock metadata at {lock_path:?}: {error}"
        ))
    })?;
    file.write_all(lock_owner().as_bytes()).map_err(|error| {
        StoreLockError::Unavailable(format!(
            "could not write store lock metadata at {lock_path:?}: {error}"
        ))
    })?;
    file.flush().map_err(|error| {
        StoreLockError::Unavailable(format!(
            "could not flush store lock metadata at {lock_path:?}: {error}"
        ))
    })?;

    Ok(file)
}

/// Split a fingerprint into table name and column list.
///
/// The format is its own documentation: `name(col,col);name(col);`. An entry
/// that does not parse is skipped rather than guessed at, because a fingerprint
/// this code cannot read is exactly when it must not claim a table is
/// unchanged.
#[must_use]
pub fn columns_by_table(fingerprint: &str) -> BTreeMap<String, String> {
    fingerprint
        .split(';')
        .filter_map(|entry| {
            let entry = entry.trim();
            let open = entry.find('(')?;
            let close = entry.rfind(')')?;
            (close > open).then(|| {
                (
                    entry[..open].to_string(),
                    entry[open + 1..close].to_string(),
                )
            })
        })
        .collect()
}

/// Which tables can be copied across as they are.
///
/// A table qualifies when it appears in both fingerprints with an identical
/// column list. A table new in `current` has nothing on disk to copy; a table
/// that changed needs migrating, not copying.
#[must_use]
pub fn unchanged(stored: &str, current: &str) -> Vec<String> {
    let stored = columns_by_table(stored);
    columns_by_table(current)
        .into_iter()
        .filter(|(table, columns)| stored.get(table) == Some(columns))
        .map(|(table, _)| table)
        .collect()
}

/// What a run did, for the log and for telling the user.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// Tables whose rows were rewritten into the new shape.
    pub migrated: Vec<String>,
    /// Tables copied across untouched.
    pub copied: Vec<String>,
    /// Tables that start empty because their columns changed and nothing here
    /// knows how to convert them.
    pub reset: Vec<String>,
    /// Tables whose migration was attempted and failed, with the reason. A
    /// subset of `reset`, kept apart because "no migration exists" and "the
    /// migration ran and could not" are different things to be told.
    pub failed: Vec<(String, String)>,
    /// Rows dropped from an otherwise-migrated table because they failed the
    /// sanity check — the field-shifted debris a mixed-shape source produces.
    pub dropped: Vec<(String, usize)>,
}

/// Salvage a mixed-shape `project_item` table, row by row, both readings.
///
/// A table written on both sides of a schema change holds v1 and v2 rows with
/// no per-row version to tell them apart, and any single reading misreads the
/// other generation into field-shifted debris. But the misreads are mutually
/// recognizable: a real item row has an `item-<uuid>` id and a real project
/// reference, and a shifted one cannot fake both. So the table is read twice,
/// once through each shape, each pass keeps only the rows that read sane, and
/// the union is the table's actual content. Rows already in `target` keep the
/// target's version (the newer store wins).
///
/// Returns (salvaged, skipped as already present, unreadable-in-both-shapes).
///
/// # Errors
/// When either store cannot be opened at all.
pub async fn salvage_items(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<(usize, usize, usize)> {
    let open_v2 = |dir: &Path| {
        let config = worktable::prelude::DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            ProjectItemWorkTable::name_snake_case(),
            ProjectItemWorkTable::version(),
        );
        async move {
            let engine = ProjectItemPersistenceEngine::new(config).await?;
            ProjectItemWorkTable::load(engine).await
        }
    };

    // Pass one: the current shape. True v2 rows read correctly; v1 rows come
    // out shifted and fail the sanity check.
    let mut sane: BTreeMap<String, ProjectItemRow> = BTreeMap::new();
    let mut seen = 0usize;
    {
        let table = open_v2(source).await?;
        for row in table.select_all().execute()? {
            seen += 1;
            if looks_like_an_item(&row) {
                sane.insert(row.id.clone(), row);
            }
        }
    }

    // Pass two: the v1 shape, read the way the migration engine reads it.
    // True v1 rows read correctly (and gain an empty `reference` through the
    // same mapping the migration uses); v2 rows come out shifted and fail.
    // A row both passes read sanely is the same row.
    {
        let config = worktable::prelude::DiskConfig::new_with_table_name(
            source.to_string_lossy().into_owned(),
            "project_item",
            1,
        );
        let engine = worktable::prelude::ReadOnlyPersistenceEngine::create(config).await?;
        let table = v1::ProjectItemWorkTable::load(engine).await?;
        for row in table.select_all().execute()? {
            // Two steps, because each migration carries a row one shape
            // forward: v1 gains `reference`, then v2 gains `priority`.
            let carried: v2::ProjectItemRow = Migrator::migrate(row, &Context);
            let carried: ProjectItemRow = Migrator::migrate(carried, &Context);
            if looks_like_an_item(&carried) {
                sane.entry(carried.id.clone()).or_insert(carried);
            }
        }
    }

    let unreadable = seen.saturating_sub(sane.len());
    let target_table = open_v2(target).await?;
    // The target is held to the same standard: debris rows it already carries
    // (the incident's shifted writes) leave as the history arrives.
    let mut existing: std::collections::BTreeSet<String> = BTreeSet::new();
    for row in target_table.select_all().execute()? {
        if looks_like_an_item(&row) {
            existing.insert(row.id);
        } else {
            target_table
                .delete(row.id)
                .await
                .map_err(|error| worktable::eyre::eyre!("{error}"))?;
        }
    }

    let mut salvaged = 0usize;
    let mut skipped = 0usize;
    for (id, row) in sane {
        if existing.contains(&id) {
            skipped += 1;
            continue;
        }
        target_table
            .insert(row)
            .await
            .map_err(|error| worktable::eyre::eyre!("{error}"))?;
        salvaged += 1;
    }
    target_table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("project_item persistence failed: {error}"))?;
    Ok((salvaged, skipped, unreadable))
}

/// Whether a migrated item row is shaped like an item row at all.
///
/// The checkable facts: item ids are minted as `item-<uuid>` and a project
/// reference is `proj-<uuid>` or the task manager's fixed id. A field-shifted
/// row fails both instantly. Statuses are deliberately not checked — the
/// vocabulary grows (`shipped`, `planning`) and a new word must not read as
/// corruption.
fn looks_like_an_item(row: &ProjectItemRow) -> bool {
    row.id.starts_with("item-")
        && (row.project_id.starts_with("proj-") || row.project_id == "home-task-manager")
}

/// Delete migrated item rows that cannot be item rows. Returns how many.
async fn scrub_items(target: &Path) -> worktable::eyre::Result<usize> {
    let config = worktable::prelude::DiskConfig::new_with_table_name(
        target.to_string_lossy().into_owned(),
        ProjectItemWorkTable::name_snake_case(),
        ProjectItemWorkTable::version(),
    );
    let engine = ProjectItemPersistenceEngine::new(config).await?;
    let table = ProjectItemWorkTable::load(engine).await?;
    let doomed: Vec<String> = table
        .select_all()
        .execute()?
        .into_iter()
        .filter(|row| !looks_like_an_item(row))
        .map(|row| row.id)
        .collect();
    let count = doomed.len();
    for id in doomed {
        table
            .delete(id)
            .await
            .map_err(|error| worktable::eyre::eyre!("{error}"))?;
    }
    table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("project_item persistence failed: {error}"))?;
    Ok(count)
}

/// The app's schema, included whole so [`rebuild_store`] can open every
/// table by its real shape. Included rather than restated: nine tables
/// restated by hand is nine chances to drift, and the two restatements this
/// crate already carries each needed a test to hold them still.
#[path = "../../../apps/gui/src/db/schema"]
pub mod app_schema {
    pub mod agent_io;
    pub mod approval_rule;
    pub mod item_completion;
    pub mod kv;
    pub mod message;
    pub mod message_chunk;
    pub mod project;
    pub mod project_item;
    pub mod pull_request;
    pub mod question;
    pub mod question_reply;
    pub mod reply_checkpoint;
    pub mod study_event;
    pub mod task_log;
    pub mod usage_cache;
    pub mod usage_ledger;
    pub mod usage_session;
}

/// One table verified during a v2 page-format conversion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V2TableImport {
    pub table: String,
    pub rows: usize,
    pub source_digest: [u8; 32],
    pub v3_digest: [u8; 32],
}

const V2_EXPORT_MAGIC: &[u8; 10] = b"AZWT2ROWS\0";
const MAX_EXPORTED_ROW_BYTES: usize = 64 * 1024 * 1024;

struct ExportedRows {
    rows: Vec<Vec<u8>>,
    source_digest: [u8; 32],
}

fn digest_archives(rows: &mut [Vec<u8>]) -> [u8; 32] {
    use sha2::{Digest as _, Sha256};

    rows.sort_unstable();
    let mut digest = Sha256::new();
    for row in rows {
        digest.update((row.len() as u64).to_le_bytes());
        digest.update(row);
    }
    digest.finalize().into()
}

fn read_v2_export(directory: &Path, table: &str) -> worktable::eyre::Result<ExportedRows> {
    use std::io::Read as _;

    let path = directory.join(format!("{table}.rows"));
    let mut input = std::io::BufReader::new(std::fs::File::open(&path)?);
    let mut magic = [0; V2_EXPORT_MAGIC.len()];
    input.read_exact(&mut magic)?;
    worktable::eyre::ensure!(
        &magic == V2_EXPORT_MAGIC,
        "{} is not an AgencyZero v2 row export",
        path.display()
    );
    let mut number = [0; 8];
    input.read_exact(&mut number)?;
    let count = usize::try_from(u64::from_le_bytes(number))?;
    let mut source_digest = [0; 32];
    input.read_exact(&mut source_digest)?;

    let mut rows = Vec::new();
    rows.try_reserve_exact(count)?;
    for ordinal in 0..count {
        input.read_exact(&mut number)?;
        let len = usize::try_from(u64::from_le_bytes(number))?;
        worktable::eyre::ensure!(
            len <= MAX_EXPORTED_ROW_BYTES,
            "{table} row {ordinal} claims {len} bytes"
        );
        let mut row = vec![0; len];
        input.read_exact(&mut row)?;
        rows.push(row);
    }
    let mut trailing = [0];
    worktable::eyre::ensure!(
        input.read(&mut trailing)? == 0,
        "{} has trailing bytes",
        path.display()
    );
    let calculated = digest_archives(&mut rows);
    worktable::eyre::ensure!(
        calculated == source_digest,
        "{table} export digest does not match its rows"
    );
    Ok(ExportedRows {
        rows,
        source_digest,
    })
}

/// Import the neutral output of the separately resolved WorkTable v2 reader.
///
/// Every v2 archive is checked before decoding. Each decoded row is then
/// re-archived with the current schema, inserted into a new v3 table, drained,
/// cold-opened in strict mode, and compared by count and full-row digest. A
/// successful report therefore proves the primary keys and every row field
/// survived; WorkTable's strict open separately proves the persisted indexes.
///
/// # Errors
/// The export is incomplete or corrupt, a row no longer matches AgencyZero's
/// schema, an insert fails, or cold verification differs. `target` is staging
/// data and may be deleted by the caller; this function never touches the v2
/// source store.
pub async fn import_v2_export(
    export: &Path,
    target: &Path,
) -> worktable::eyre::Result<Vec<V2TableImport>> {
    worktable::eyre::ensure!(
        !target.exists(),
        "target {} already exists",
        target.display()
    );
    std::fs::create_dir(target)?;

    macro_rules! import {
        ($module:ident, $Row:ident, $Engine:ident, $Table:ident) => {{
            let table = app_schema::$module::$Table::name_snake_case();
            let exported = read_v2_export(export, table)?;
            let mut decoded = Vec::new();
            decoded.try_reserve_exact(exported.rows.len())?;
            let mut canonical = Vec::new();
            canonical.try_reserve_exact(exported.rows.len())?;
            for (ordinal, archive) in exported.rows.iter().enumerate() {
                let row =
                    rkyv::from_bytes::<app_schema::$module::$Row, rkyv::rancor::Error>(archive)
                        .map_err(|error| {
                            worktable::eyre::eyre!(
                                "v2 {table} row {ordinal} would not decode: {error}"
                            )
                        })?;
                canonical.push(
                    rkyv::to_bytes::<rkyv::rancor::Error>(&row)
                        .map_err(|error| {
                            worktable::eyre::eyre!(
                                "v3 {table} row {ordinal} would not archive: {error}"
                            )
                        })?
                        .to_vec(),
                );
                decoded.push(row);
            }
            let expected_digest = digest_archives(&mut canonical);
            let config = DiskConfig::new_with_table_name(
                target.to_string_lossy().into_owned(),
                table,
                app_schema::$module::$Table::version(),
            );
            let engine = app_schema::$module::$Engine::new(config).await?;
            let fresh = app_schema::$module::$Table::load(engine).await?;
            for row in decoded {
                fresh
                    .insert(row)
                    .await
                    .map_err(|error| worktable::eyre::eyre!("v3 {table} insert failed: {error}"))?;
            }
            fresh.wait_for_ops().await.map_err(|error| {
                worktable::eyre::eyre!("v3 {table} persistence failed: {error}")
            })?;
            fresh
                .close()
                .await
                .map_err(|error| worktable::eyre::eyre!("v3 {table} close failed: {error}"))?;

            let config = DiskConfig::new_with_table_name(
                target.to_string_lossy().into_owned(),
                table,
                app_schema::$module::$Table::version(),
            );
            let engine = app_schema::$module::$Engine::new(config).await?;
            let verified = app_schema::$module::$Table::load(engine).await?;
            let mut verified_archives = Vec::new();
            for row in verified.select_all().execute()? {
                verified_archives.push(
                    rkyv::to_bytes::<rkyv::rancor::Error>(&row)
                        .map_err(|error| {
                            worktable::eyre::eyre!(
                                "verified v3 {table} row would not archive: {error}"
                            )
                        })?
                        .to_vec(),
                );
            }
            let count = verified_archives.len();
            let verified_digest = digest_archives(&mut verified_archives);
            verified.close().await.map_err(|error| {
                worktable::eyre::eyre!("verified v3 {table} close failed: {error}")
            })?;
            worktable::eyre::ensure!(
                count == exported.rows.len(),
                "v3 {table} cold open found {count} of {} rows",
                exported.rows.len()
            );
            worktable::eyre::ensure!(
                verified_digest == expected_digest,
                "v3 {table} cold-open digest differs from the decoded v2 rows"
            );
            V2TableImport {
                table: table.to_string(),
                rows: count,
                source_digest: exported.source_digest,
                v3_digest: verified_digest,
            }
        }};
    }

    Ok(vec![
        import!(kv, KvRow, KvPersistenceEngine, KvWorkTable),
        import!(
            project,
            ProjectRow,
            ProjectPersistenceEngine,
            ProjectWorkTable
        ),
        import!(
            project_item,
            ProjectItemRow,
            ProjectItemPersistenceEngine,
            ProjectItemWorkTable
        ),
        import!(
            item_completion,
            ItemCompletionRow,
            ItemCompletionPersistenceEngine,
            ItemCompletionWorkTable
        ),
        import!(
            message,
            MessageRow,
            MessagePersistenceEngine,
            MessageWorkTable
        ),
        import!(
            message_chunk,
            MessageChunkRow,
            MessageChunkPersistenceEngine,
            MessageChunkWorkTable
        ),
        import!(
            task_log,
            TaskLogRow,
            TaskLogPersistenceEngine,
            TaskLogWorkTable
        ),
        import!(
            agent_io,
            AgentIoRowRow,
            AgentIoRowPersistenceEngine,
            AgentIoRowWorkTable
        ),
        import!(
            usage_ledger,
            UsageLedgerRow,
            UsageLedgerPersistenceEngine,
            UsageLedgerWorkTable
        ),
        import!(
            usage_cache,
            UsageCacheRow,
            UsageCachePersistenceEngine,
            UsageCacheWorkTable
        ),
        import!(
            usage_session,
            UsageSessionRow,
            UsageSessionPersistenceEngine,
            UsageSessionWorkTable
        ),
        import!(
            approval_rule,
            ApprovalRuleRow,
            ApprovalRulePersistenceEngine,
            ApprovalRuleWorkTable
        ),
        import!(
            pull_request,
            PullRequestRow,
            PullRequestPersistenceEngine,
            PullRequestWorkTable
        ),
        import!(
            question,
            QuestionRow,
            QuestionPersistenceEngine,
            QuestionWorkTable
        ),
        import!(
            question_reply,
            QuestionReplyRow,
            QuestionReplyPersistenceEngine,
            QuestionReplyWorkTable
        ),
        import!(
            reply_checkpoint,
            ReplyCheckpointRow,
            ReplyCheckpointPersistenceEngine,
            ReplyCheckpointWorkTable
        ),
        import!(
            study_event,
            StudyEventRow,
            StudyEventPersistenceEngine,
            StudyEventWorkTable
        ),
    ])
}

#[derive(Debug)]
struct PageMigrationPaths {
    stage: std::path::PathBuf,
    export: std::path::PathBuf,
    backup: std::path::PathBuf,
    state: std::path::PathBuf,
}

impl PageMigrationPaths {
    fn for_store(store: &Path) -> Self {
        Self {
            stage: sibling_with_suffix(store, "v3-migration-stage"),
            export: sibling_with_suffix(store, "v2-migration-export"),
            backup: sibling_with_suffix(store, "v2-preserved"),
            state: sibling_with_suffix(store, "v3-migration-state"),
        }
    }
}

fn sibling_with_suffix(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut name = path.file_name().unwrap_or(path.as_os_str()).to_os_string();
    name.push(".");
    name.push(suffix);
    path.with_file_name(name)
}

/// Result of the automatic first-load page-format migration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct V2MigrationReport {
    pub tables: Vec<V2TableImport>,
}

fn sync_parent(path: &Path) -> worktable::eyre::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| worktable::eyre::eyre!("{} has no parent directory", path.display()))?;
    std::fs::File::open(parent)?.sync_all()?;
    Ok(())
}

/// Make an internally-created store tree durable before publishing any state
/// that permits it to replace the source.
///
/// WorkTable's `close` drains the writer and closes its files, which makes a
/// strict cold reopen meaningful, but closing a file is not an fsync. Sync
/// files before their containing directories, then the stage root before its
/// parent: after the durable `validated` phase exists, crash recovery is
/// allowed to promote this tree and delete the v2 source.
fn sync_store_tree(path: &Path) -> worktable::eyre::Result<()> {
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            sync_store_tree(&entry.path())?;
        } else if file_type.is_file() {
            std::fs::File::open(entry.path())?.sync_all()?;
        } else {
            worktable::eyre::bail!(
                "staged v3 store contains unsupported filesystem entry {}",
                entry.path().display()
            );
        }
    }
    std::fs::File::open(path)?.sync_all()?;
    Ok(())
}

fn write_migration_phase(path: &Path, phase: &str) -> worktable::eyre::Result<()> {
    let temporary = sibling_with_suffix(path, "next");
    {
        use std::io::Write as _;
        let mut file = std::fs::File::create(&temporary)?;
        writeln!(file, "{phase}")?;
        file.sync_all()?;
    }
    std::fs::rename(&temporary, path)?;
    sync_parent(path)
}

fn remove_derived(path: &Path) -> worktable::eyre::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => std::fs::remove_dir_all(path)?,
        Ok(_) => std::fs::remove_file(path)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

/// A file written inside the staged tree, so the promoted directory says what
/// it is rather than being inferred from where it sits.
///
/// The phase marker records how far the sequence got, never which tree ended up
/// at `store`, and every ambiguity in this state machine came from that. The
/// rollback below can leave the **v2** directory back at `store` with the marker
/// still reading `source-preserved`, which is byte for byte the shape a crash
/// between the stage rename and the final marker leaves behind. One of those
/// wants the backup deleted and the other wants it kept, and from outside the
/// two are indistinguishable. Because this rides inside the tree, the rename
/// that publishes v3 carries it atomically: if it is at `store`, the promotion
/// happened.
const PROMOTED_MARKER: &str = ".agencyzero-v3-promoted";

fn write_promotion_marker(tree: &Path) -> worktable::eyre::Result<()> {
    let path = tree.join(PROMOTED_MARKER);
    {
        use std::io::Write as _;
        let mut file = std::fs::File::create(&path)?;
        writeln!(file, "v3")?;
        file.sync_all()?;
    }
    sync_parent(&path)
}

/// Whether `tree` is the migrated v3 store rather than the preserved v2 source.
fn is_promoted(tree: &Path) -> bool {
    tree.join(PROMOTED_MARKER).is_file()
}

fn finish_page_format_promotion(
    store: &Path,
    paths: &PageMigrationPaths,
) -> worktable::eyre::Result<()> {
    // The stage rename may have reached disk before the final phase marker.
    // In that state the live v3 directory and retained v2 backup are already
    // exactly where they belong; only the durable state needs catching up.
    //
    // `is_promoted` is what makes that safe to act on. The same directory
    // shape is also what a rolled-back promotion leaves, and there the tree at
    // `store` is the v2 source: deleting the backup then would destroy the only
    // copy of the owner's data.
    if store.is_dir() && paths.backup.is_dir() && !paths.stage.exists() {
        // Refusing is the safe answer, and the only one available: the two
        // states differ by which tree is live, and without the sentinel there
        // is nothing on disk that says. The alternative is a coin flip whose
        // losing side deletes the owner's only copy.
        worktable::eyre::ensure!(
            is_promoted(store),
            "refusing to discard the preserved v2 backup: {} is not the promoted v3 store, \
             so this is an interrupted rollback rather than a completed promotion. \
             If {} is the wanted store, move it back over {} by hand; if it is not, \
             the v2 data is the one already live.",
            store.display(),
            paths.backup.display(),
            store.display()
        );
        write_migration_phase(&paths.state, "complete")?;
        remove_derived(&paths.backup)?;
        remove_derived(&paths.export)?;
        sync_parent(store)?;
        return Ok(());
    }
    if store.is_dir() {
        worktable::eyre::ensure!(
            !paths.backup.exists(),
            "refusing to overwrite existing v2 backup {}",
            paths.backup.display()
        );
        std::fs::rename(store, &paths.backup)?;
        sync_parent(store)?;
    } else {
        worktable::eyre::ensure!(
            paths.backup.is_dir(),
            "migration source and preserved backup are both absent"
        );
    }
    write_migration_phase(&paths.state, "source-preserved")?;

    if paths.stage.is_dir() {
        // Written before the rename, not after, so it travels with the tree.
        // A marker written afterwards would leave the window this exists to
        // close: promoted on disk, and no durable way to know it.
        write_promotion_marker(&paths.stage)?;
        if let Err(error) = std::fs::rename(&paths.stage, store) {
            if !store.exists() {
                // The rollback's own failures used to be discarded with
                // `let _`, so a rollback that did not happen was reported as
                // one that did: the owner was told their v2 data was "retained
                // at its durable v2-preserved path" by code that had no idea
                // whether it was. Both outcomes are now spelled out, because
                // they need different things from whoever reads the error.
                let restored = std::fs::rename(&paths.backup, store)
                    .map_err(worktable::eyre::Report::from)
                    .and_then(|()| sync_parent(store))
                    // Back to `validated`: the source is no longer preserved
                    // elsewhere, and leaving the marker claiming it is would
                    // send the next boot to finish a promotion that was undone.
                    .and_then(|()| write_migration_phase(&paths.state, "validated"));
                return Err(match restored {
                    Ok(()) => worktable::eyre::eyre!(
                        "could not promote staged v3 store: {error}. The original v2 store \
                         was restored and is live again."
                    ),
                    Err(rollback) => worktable::eyre::eyre!(
                        "could not promote staged v3 store: {error}. Restoring the original \
                         also failed: {rollback}. The v2 store is intact at {}, and must be \
                         moved back to {} by hand.",
                        paths.backup.display(),
                        store.display()
                    ),
                });
            }
            return Err(worktable::eyre::eyre!(
                "could not promote staged v3 store: {error}"
            ));
        }
        sync_parent(store)?;
    } else {
        worktable::eyre::ensure!(
            store.is_dir() && paths.backup.is_dir(),
            "migration has neither a staged nor promoted v3 store"
        );
    }
    write_migration_phase(&paths.state, "complete")?;
    remove_derived(&paths.backup)?;
    remove_derived(&paths.export)?;
    sync_parent(store)?;
    Ok(())
}

/// Resume an interrupted page-format promotion before any table is opened.
///
/// Returns `true` when a prior migration is already complete or was completed
/// by this call. An interrupted export/import is discarded because it contains
/// only derived bytes; the untouched v2 source will be exported again.
///
/// # Errors
/// Durable state and filesystem contents disagree, or a rename/sync fails.
pub fn resume_page_format_migration(store: &Path) -> worktable::eyre::Result<bool> {
    let paths = PageMigrationPaths::for_store(store);
    let phase = match std::fs::read_to_string(&paths.state) {
        Ok(phase) => phase.trim().to_string(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // No marker does not always mean nothing happened. The marker is
            // published by create-temp-then-rename, so a run that died after
            // `rename(store -> backup)` but before that rename landed leaves
            // the source preserved and no record of it. Read as "nothing to
            // do", the app then finds no store, and `migrate_page_format_v2`
            // refuses for as long as the backup exists: unbootable, with no
            // path out that the app can take on its own.
            //
            // The backup is the durable fact here, so trust it over the
            // missing marker and finish what the interrupted run started.
            if !store.exists() && paths.backup.is_dir() {
                finish_page_format_promotion(store, &paths)?;
                return Ok(true);
            }
            return Ok(false);
        }
        Err(error) => return Err(error.into()),
    };
    match phase.as_str() {
        "exporting" => {
            worktable::eyre::ensure!(
                store.is_dir() && !paths.backup.exists(),
                "interrupted export no longer has its sole v2 source"
            );
            remove_derived(&paths.stage)?;
            remove_derived(&paths.export)?;
            std::fs::remove_file(&paths.state)?;
            sync_parent(store)?;
            Ok(false)
        }
        "validated" | "source-preserved" => {
            finish_page_format_promotion(store, &paths)?;
            Ok(true)
        }
        "complete" => {
            worktable::eyre::ensure!(
                store.is_dir() && !paths.stage.exists(),
                "completed migration state does not match the live v3 store"
            );
            // No sentinel check here, deliberately. `complete` is written only
            // after the v3 tree is live, so the phase is already the proof, and
            // it is the one phase that is unambiguous without help. Demanding
            // the sentinel as well would refuse to boot every store migrated
            // before the sentinel existed: their marker says `complete` and
            // their tree, correctly, has no such file. The ambiguity this
            // guards against lives in `source-preserved`, where the phase
            // cannot distinguish a promotion from a rollback, and that is
            // where `finish_page_format_promotion` checks it.
            remove_derived(&paths.backup)?;
            remove_derived(&paths.export)?;
            sync_parent(store)?;
            Ok(true)
        }
        other => Err(worktable::eyre::eyre!(
            "unknown v3 migration phase {other:?}"
        )),
    }
}

/// Automatically convert and promote one v2 AgencyZero store.
///
/// The bundled `reader` is a separately resolved, read-only WorkTable v2
/// executable. It emits neutral row archives. This process imports those rows
/// into a sibling v3 staging directory, drains and cold-verifies every table,
/// then preserves the original directory before two same-filesystem renames
/// publish v3. On any pre-promotion failure the source is untouched.
///
/// # Errors
/// The reader is missing/fails, import or cold validation fails, durable state
/// cannot be synced, or promotion cannot be completed or rolled back.
pub fn migrate_page_format_v2(
    store: &Path,
    reader: &Path,
) -> worktable::eyre::Result<V2MigrationReport> {
    worktable::eyre::ensure!(store.is_dir(), "v2 store {} is absent", store.display());
    worktable::eyre::ensure!(reader.is_file(), "v2 reader {} is absent", reader.display());
    let paths = PageMigrationPaths::for_store(store);
    worktable::eyre::ensure!(
        !paths.backup.exists(),
        "refusing to overwrite existing v2 backup {}",
        paths.backup.display()
    );
    remove_derived(&paths.stage)?;
    remove_derived(&paths.export)?;
    write_migration_phase(&paths.state, "exporting")?;

    let status = std::process::Command::new(reader)
        .arg(store)
        .arg(&paths.export)
        .status()
        .map_err(|error| worktable::eyre::eyre!("could not start v2 reader: {error}"))?;
    if !status.success() {
        remove_derived(&paths.stage)?;
        remove_derived(&paths.export)?;
        std::fs::remove_file(&paths.state)?;
        return Err(worktable::eyre::eyre!("v2 reader exited with {status}"));
    }

    let tables = match nagoya::block_on(import_v2_export(&paths.export, &paths.stage)) {
        Ok(report) => report,
        Err(error) => {
            remove_derived(&paths.stage)?;
            remove_derived(&paths.export)?;
            std::fs::remove_file(&paths.state)?;
            return Err(error);
        }
    };
    sync_store_tree(&paths.stage)?;
    sync_parent(&paths.stage)?;
    write_migration_phase(&paths.state, "validated")?;
    finish_page_format_promotion(store, &paths)?;
    Ok(V2MigrationReport { tables })
}

/// Merge one project's bounded message window into an existing store.
///
/// Rows retain their original ids and timestamps. Existing ids are skipped,
/// making a repair safe to re-run after interruption. The caller must hold
/// both stores' process locks for the whole operation.
pub async fn merge_message_window(
    source: &Path,
    target: &Path,
    project_id: &str,
    after_inclusive: &str,
    before_exclusive: &str,
) -> worktable::eyre::Result<MessageMergeReport> {
    use app_schema::message::{MessagePersistenceEngine, MessageWorkTable};

    let open = |dir: &Path| {
        let config = DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            MessageWorkTable::name_snake_case(),
            MessageWorkTable::version(),
        );
        async move {
            let engine = MessagePersistenceEngine::new(config).await?;
            MessageWorkTable::load(engine).await
        }
    };

    let source_table = open(source).await?;
    let mut candidates: Vec<_> = source_table
        .select_all()
        .execute()?
        .into_iter()
        .filter(|row| {
            row.project_id == project_id
                && row.created_at.as_str() >= after_inclusive
                && row.created_at.as_str() < before_exclusive
        })
        .collect();
    candidates.sort_by(|left, right| left.created_at.cmp(&right.created_at));

    let target_table = open(target).await?;
    let mut target_ids: BTreeSet<String> = target_table
        .select_all()
        .execute()?
        .into_iter()
        .map(|row| row.id)
        .collect();
    let mut inserted = 0;
    for row in &candidates {
        if target_ids.insert(row.id.clone()) {
            target_table
                .insert(row.clone())
                .await
                .map_err(|error| worktable::eyre::eyre!("message {}: {error}", row.id))?;
            inserted += 1;
        }
    }
    target_table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("message persistence failed: {error}"))?;

    let verified: BTreeSet<String> = target_table
        .select_all()
        .execute()?
        .into_iter()
        .map(|row| row.id)
        .collect();
    if let Some(missing) = candidates.iter().find(|row| !verified.contains(&row.id)) {
        return Err(worktable::eyre::eyre!(
            "message {} was absent after the merge drained",
            missing.id
        ));
    }
    source_table
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close source message table: {error}"))?;
    target_table
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close target message table: {error}"))?;

    Ok(MessageMergeReport {
        candidates: candidates.len(),
        inserted,
        already_present: candidates.len() - inserted,
    })
}

/// Restore one explicit provider-session pointer without overwriting a
/// different nonempty pointer. The caller must hold the store lock.
pub async fn restore_provider_session(
    target: &Path,
    project_id: &str,
    agent: &str,
    session_id: &str,
) -> worktable::eyre::Result<()> {
    restore_provider_session_forced(target, project_id, agent, session_id, false).await
}

/// As [`restore_provider_session`], but `force` allows redirecting a project
/// that already points somewhere else.
///
/// The guard exists because silently repointing a live conversation is the
/// worse failure. Correcting a pointer that was written to the wrong project
/// is the case it gets in the way of, so that case has to say so explicitly.
pub async fn restore_provider_session_forced(
    target: &Path,
    project_id: &str,
    agent: &str,
    session_id: &str,
    force: bool,
) -> worktable::eyre::Result<()> {
    use app_schema::kv::{KvPersistenceEngine, KvRow, KvWorkTable};

    if session_id.is_empty() {
        return Err(worktable::eyre::eyre!("a session id may not be empty"));
    }
    let key = match agent {
        "claude" => format!("session:{project_id}"),
        "codex" => format!("session:codex:{project_id}"),
        other => return Err(worktable::eyre::eyre!("unsupported provider: {other}")),
    };
    let config = DiskConfig::new_with_table_name(
        target.to_string_lossy().into_owned(),
        KvWorkTable::name_snake_case(),
        KvWorkTable::version(),
    );
    let engine = KvPersistenceEngine::new(config).await?;
    let table = KvWorkTable::load(engine).await?;
    if let Some(existing) = table
        .select_all()
        .execute()?
        .into_iter()
        .find(|row| row.key == key)
        && !existing.value.is_empty()
        && existing.value != session_id
        && !force
    {
        return Err(worktable::eyre::eyre!(
            "{agent} already points at another nonempty session: {}",
            existing.value
        ));
    }
    table
        .upsert(KvRow {
            key,
            value: session_id.to_string(),
            updated_at: chrono::Utc::now().to_rfc3339(),
        })
        .await?;
    table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("kv persistence failed: {error}"))?;
    table
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close kv table: {error}"))?;
    Ok(())
}

/// Drop a pending-reset marker, so the project resumes its pointer again.
///
/// The marker shadows a perfectly good session id: the pointer survives a
/// reset, but every reader that asks "what continues next" is told nothing
/// does. Clearing it is the difference between a session that is present and
/// one that is merely stored.
pub async fn clear_fresh_session(
    target: &Path,
    project_id: &str,
    agent: &str,
) -> worktable::eyre::Result<()> {
    use app_schema::kv::{KvPersistenceEngine, KvRow, KvWorkTable};

    let key = format!("fresh-session-next:{agent}:{project_id}");
    let config = DiskConfig::new_with_table_name(
        target.to_string_lossy().into_owned(),
        KvWorkTable::name_snake_case(),
        KvWorkTable::version(),
    );
    let engine = KvPersistenceEngine::new(config).await?;
    let table = KvWorkTable::load(engine).await?;
    let existing = table
        .select_all()
        .execute()?
        .into_iter()
        .find(|row| row.key == key);
    match existing {
        None => {
            println!("no pending reset for {agent} on {project_id}");
            return Ok(());
        }
        Some(row) => println!("clearing pending reset (value {:?})", row.value),
    }
    // Emptied rather than deleted: the reader tests for "1", so an empty value
    // is already "no pending reset", and it avoids a delete on a table this
    // tool has no other reason to remove rows from.
    table
        .upsert(KvRow {
            key,
            value: String::new(),
            updated_at: chrono::Utc::now().to_rfc3339(),
        })
        .await?;
    table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("kv persistence failed: {error}"))?;
    table
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close kv table: {error}"))?;
    Ok(())
}

/// Rebuild every table of a store, row by row, into a brand-new store.
///
/// The nuclear form of [`rebuild_task_log`], for when the poisoned table
/// cannot be named: every row that reads through the current schema is
/// inserted into a fresh table in `target`, and every table's internal page
/// accounting starts from zero. The kv rows carry the schema fingerprint
/// across, so the result boots as a current store.
///
/// Rows are carried verbatim and unfiltered: the poison this launders lives
/// in page accounting, not in rows, and a row that reads at all reads
/// correctly. Returns (table, rows carried) per table.
///
/// # Errors
/// When any table cannot be opened or any insert fails: a half-rebuilt store
/// must not pass as a whole one, so the caller deletes the target and
/// investigates. Run it against a copy or a snapshot, never the live store.
pub async fn rebuild_store(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<Vec<(String, usize)>> {
    macro_rules! carry {
        ($module:ident, $engine:ident, $table:ident) => {{
            let table_name = app_schema::$module::$table::name_snake_case();
            if !source.join(table_name).is_dir() {
                None
            } else {
                // Progress to stderr before the scan, so the one line a fatal
                // signal cuts off names the table that killed it.
                eprintln!("scanning {table_name}...");
                let open = |dir: &Path, mode| {
                    let config = worktable::prelude::DiskConfig::new_with_table_name(
                        dir.to_string_lossy().into_owned(),
                        table_name,
                        app_schema::$module::$table::version(),
                    );
                    async move {
                        let engine = Box::pin(app_schema::$module::$engine::new(config)).await?;
                        Box::pin(app_schema::$module::$table::load_with(engine, mode)).await
                    }
                };
                let rows = {
                    // A rebuild is the explicit offline recovery boundary. Beta 17
                    // correctly refuses stale cross-index state in normal strict
                    // opens, but the primary index can still supply individually
                    // validated rows for a clean destination.
                    let table = open(source, worktable::prelude::LoadMode::Recovery).await?;
                    let rows = table.select_all().execute()?;
                    table.close().await.map_err(|error| {
                        worktable::eyre::eyre!(
                            "{} source close failed: {error}",
                            app_schema::$module::$table::name_snake_case()
                        )
                    })?;
                    rows
                };
                let count = rows.len();
                let fresh = open(target, worktable::prelude::LoadMode::Strict).await?;
                for row in rows {
                    fresh.insert(row).await.map_err(|error| {
                        worktable::eyre::eyre!(
                            "{}: {error}",
                            app_schema::$module::$table::name_snake_case()
                        )
                    })?;
                }
                fresh.wait_for_ops().await.map_err(|error| {
                    worktable::eyre::eyre!(
                        "{} persistence failed: {error}",
                        app_schema::$module::$table::name_snake_case()
                    )
                })?;
                fresh.close().await.map_err(|error| {
                    worktable::eyre::eyre!(
                        "{} target close failed: {error}",
                        app_schema::$module::$table::name_snake_case()
                    )
                })?;

                // Recovery is complete only when the rebuilt table passes the
                // same strict audit used by normal application startup.
                let verified = open(target, worktable::prelude::LoadMode::Strict).await?;
                let verified_count = verified.select_all().execute()?.len();
                verified.close().await.map_err(|error| {
                    worktable::eyre::eyre!(
                        "{} verification close failed: {error}",
                        app_schema::$module::$table::name_snake_case()
                    )
                })?;
                worktable::eyre::ensure!(
                    verified_count == count,
                    "{} strict verification found {verified_count} of {count} rows",
                    table_name
                );
                Some((table_name.to_string(), count))
            }
        }};
    }

    Ok(vec![
        carry!(kv, KvPersistenceEngine, KvWorkTable),
        carry!(project, ProjectPersistenceEngine, ProjectWorkTable),
        carry!(
            project_item,
            ProjectItemPersistenceEngine,
            ProjectItemWorkTable
        ),
        carry!(
            item_completion,
            ItemCompletionPersistenceEngine,
            ItemCompletionWorkTable
        ),
        carry!(message, MessagePersistenceEngine, MessageWorkTable),
        carry!(
            message_chunk,
            MessageChunkPersistenceEngine,
            MessageChunkWorkTable
        ),
        carry!(task_log, TaskLogPersistenceEngine, TaskLogWorkTable),
        carry!(agent_io, AgentIoRowPersistenceEngine, AgentIoRowWorkTable),
        carry!(
            usage_ledger,
            UsageLedgerPersistenceEngine,
            UsageLedgerWorkTable
        ),
        carry!(
            usage_cache,
            UsageCachePersistenceEngine,
            UsageCacheWorkTable
        ),
        carry!(
            usage_session,
            UsageSessionPersistenceEngine,
            UsageSessionWorkTable
        ),
        carry!(
            approval_rule,
            ApprovalRulePersistenceEngine,
            ApprovalRuleWorkTable
        ),
        carry!(
            pull_request,
            PullRequestPersistenceEngine,
            PullRequestWorkTable
        ),
        carry!(question, QuestionPersistenceEngine, QuestionWorkTable),
        carry!(
            question_reply,
            QuestionReplyPersistenceEngine,
            QuestionReplyWorkTable
        ),
        carry!(
            reply_checkpoint,
            ReplyCheckpointPersistenceEngine,
            ReplyCheckpointWorkTable
        ),
        carry!(
            study_event,
            StudyEventPersistenceEngine,
            StudyEventWorkTable
        ),
    ]
    .into_iter()
    .flatten()
    .collect())
}

/// Rebuild `task_log` row by row into a fresh table, discarding the old
/// table's internal page accounting.
///
/// # Why a rebuild verb exists at all
///
/// An oversized insert (a row larger than a 16K page) does not fail cleanly:
/// it leaves the table's free-page accounting inconsistent while every
/// existing row still reads back fine. The damage is invisible until the next
/// append lands on a poisoned page, and then the store dies of SIGBUS. A file
/// copy of such a table copies the poison; twice this store was "repaired"
/// that way and twice it died on the next session. Reading the rows out and
/// inserting them into a brand-new table is the only copy that launders the
/// accounting.
///
/// `target` must not already contain a `task_log` table: the point is a fresh
/// one, and merging into damaged accounting would defeat it. Rows that do not
/// look like task-log rows (id `log-*`, project `proj-*`) are dropped as
/// debris and counted.
///
/// Returns (rebuilt, dropped-as-debris).
///
/// # Errors
/// When the source cannot be opened or the target insert fails. Run against a
/// copy of the source: the engine used to scan it is the ordinary read-write
/// one.
pub async fn rebuild_task_log(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<(usize, usize)> {
    let open = |dir: &Path| {
        let config = worktable::prelude::DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            TaskLogWorkTable::name_snake_case(),
            TaskLogWorkTable::version(),
        );
        async move {
            let engine = TaskLogPersistenceEngine::new(config).await?;
            TaskLogWorkTable::load(engine).await
        }
    };

    let mut rebuilt = 0usize;
    let mut dropped = 0usize;
    let rows = {
        let table = open(source).await?;
        table.select_all().execute()?
    };
    let target_table = open(target).await?;
    for row in rows {
        if row.id.starts_with("log-") && row.project_id.starts_with("proj-") {
            target_table
                .insert(row)
                .await
                .map_err(|error| worktable::eyre::eyre!("{error}"))?;
            rebuilt += 1;
        } else {
            dropped += 1;
        }
    }
    target_table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("task_log persistence failed: {error}"))?;
    Ok((rebuilt, dropped))
}

/// Recover a task log whose string primary index is unreadable.
///
/// The non-unique `project_idx` remains an independent map from project ids to
/// row links. Recovery copies only `task_log` into private scratch space,
/// replaces the scratch primary index with an empty one, then uses WorkTable's
/// explicit recovery load to validate and read every surviving secondary-index
/// entry. Rows are inserted into a fresh target table, which reconstructs both
/// indexes and data-page accounting.
///
/// `source` is never opened for writing and is never modified. `target` must
/// not exist. A caller can validate the result before swapping only the
/// repaired table into a store.
pub async fn recover_task_log_index(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<TaskLogRecoveryReport> {
    use std::collections::{BTreeMap, BTreeSet};

    let scratch = tempfile::tempdir()?;
    let scratch_store = scratch.path().join("store");
    let scratch_table = scratch_store.join("task_log");
    copy_dir(&source.join("task_log"), &scratch_table)?;

    // Read the surviving secondary index directly to discover every key,
    // including projects that may since have been deleted from the project
    // table. This handle writes nothing because no events are applied.
    let mut project_index = <SpaceIndexUnsized<
        String,
        { INNER_PAGE_SIZE as u32 },
        { PAGE_SIZE as u32 },
    > as SpaceIndexOps<String>>::secondary_from_table_files_path(
        scratch_table.to_string_lossy().into_owned(),
        "project_idx",
        TaskLogWorkTable::version(),
    )
    .await?;
    let project_ids: BTreeSet<String> = project_index
        .parse_indexset()
        .await?
        .iter()
        .map(|(project_id, _)| project_id.clone())
        .collect();
    drop(project_index);

    // Preserve the bad file inside the disposable scratch directory. Recovery
    // mode permits the now-empty primary index to disagree with project_idx,
    // but still validates every surviving project-index key and row link.
    nagoya::io::rename(
        scratch_table.join("primary.wt.idx"),
        scratch_table.join("primary.wt.idx.corrupt"),
    )
    .await?;

    let open = |dir: &Path| {
        let config = worktable::prelude::DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            TaskLogWorkTable::name_snake_case(),
            TaskLogWorkTable::version(),
        );
        async move {
            let engine = TaskLogPersistenceEngine::new(config).await?;
            TaskLogWorkTable::load(engine).await
        }
    };

    let config = worktable::prelude::DiskConfig::new_with_table_name(
        scratch_store.to_string_lossy().into_owned(),
        TaskLogWorkTable::name_snake_case(),
        TaskLogWorkTable::version(),
    );
    let engine = TaskLogPersistenceEngine::new(config).await?;
    let damaged = TaskLogWorkTable::load_with(engine, LoadMode::Recovery).await?;
    let mut rows = BTreeMap::new();
    for project_id in &project_ids {
        for row in damaged.select_by_project_id(project_id.clone()).execute()? {
            rows.insert(row.id.clone(), row);
        }
    }

    let fresh = open(target).await?;
    for row in rows.values().cloned() {
        fresh
            .insert(row)
            .await
            .map_err(|error| worktable::eyre::eyre!("task_log: {error}"))?;
    }
    fresh
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("task_log persistence failed: {error}"))?;

    let recovered = fresh.select_all().execute()?.len();
    if recovered != rows.len() {
        return Err(worktable::eyre::eyre!(
            "verification counted {recovered} row(s), but recovery read {}",
            rows.len()
        ));
    }
    fresh
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close rebuilt task_log: {error}"))?;
    damaged
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close scratch task_log: {error}"))?;

    Ok(TaskLogRecoveryReport {
        rows: recovered,
        projects: project_ids.len(),
    })
}

/// Recover a transcript whose string secondary index is unreadable.
///
/// The primary index remains the authoritative map from message ids to row
/// links. Each linked row is read directly from the data file, validated, and
/// inserted into a brand-new table that rebuilds both indexes. The source is
/// never opened as a WorkTable and is not modified.
pub async fn recover_message_index(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<MessageRecoveryReport> {
    use app_schema::message::{MessagePersistenceEngine, MessageRow, MessageWorkTable};
    use nagoya::io::Read as _;
    use std::collections::HashSet;

    type StoredMessage = <MessageRow as StorableRow>::WrappedRow;

    let table_path = source.join("message");
    let mut primary = <SpaceIndexUnsized<String, { INNER_PAGE_SIZE as u32 }, { PAGE_SIZE as u32 }> as SpaceIndexOps<
        String,
    >>::primary_from_table_files_path(
        table_path.to_string_lossy().into_owned(),
        MessageWorkTable::version(),
    )
    .await?;
    let primary_index = primary.parse_indexset().await?;
    let mut data_file = worktable::fsx::open_read_only(table_path.join(".wt.data")).await?;
    let mut rows = BTreeMap::new();
    for (id, link) in primary_index.iter() {
        worktable::data_bucket::seek_by_link::<{ PAGE_SIZE as u32 }>(&mut data_file, link).await?;
        let mut bytes = vec![0u8; link.length as usize];
        data_file.read_exact(&mut bytes).await?;
        let stored =
            rkyv::from_bytes::<StoredMessage, rkyv::rancor::Error>(&bytes).map_err(|error| {
                worktable::eyre::eyre!("message {id} failed row validation: {error}")
            })?;
        if stored.is_deleted() || stored.is_ghosted() || stored.is_vacuumed() {
            return Err(worktable::eyre::eyre!(
                "message {id} points to a deleted, ghosted, or vacuumed row"
            ));
        }
        let row = stored.get_inner();
        if row.id != *id {
            return Err(worktable::eyre::eyre!(
                "primary key {id} points to row {}",
                row.id
            ));
        }
        rows.insert(id.clone(), row);
    }
    drop(primary);

    let open = |dir: &Path| {
        let config = DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            MessageWorkTable::name_snake_case(),
            MessageWorkTable::version(),
        );
        async move {
            let engine = MessagePersistenceEngine::new(config).await?;
            MessageWorkTable::load(engine).await
        }
    };

    let fresh = open(target).await?;
    for row in rows.values().cloned() {
        fresh
            .insert(row)
            .await
            .map_err(|error| worktable::eyre::eyre!("message: {error}"))?;
    }
    fresh
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("message persistence failed: {error}"))?;

    let recovered = fresh.select_all().execute()?.len();
    if recovered != rows.len() {
        return Err(worktable::eyre::eyre!(
            "verification counted {recovered} row(s), but recovery read {}",
            rows.len()
        ));
    }
    fresh
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close rebuilt message: {error}"))?;

    let project_ids: HashSet<&str> = rows.values().map(|row| row.project_id.as_str()).collect();

    Ok(MessageRecoveryReport {
        rows: recovered,
        projects: project_ids.len(),
    })
}

/// Recover pull requests whose project secondary index is unreadable or torn.
///
/// The primary index remains the authoritative map from pull-request ids to
/// row links. Each linked row is read directly from the data file, validated,
/// and inserted into a brand-new table that rebuilds both indexes. The source
/// is never opened as a WorkTable and is not modified.
pub async fn recover_pull_request_index(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<PullRequestRecoveryReport> {
    let report = rebuild_pull_request_index(source, target, false).await?;
    Ok(PullRequestRecoveryReport {
        rows: report.rows,
        projects: report.projects,
    })
}

/// Insert recovered items, as JSON, into an existing store.
///
/// The companion to [`salvage_item_index`] for the case that verb cannot
/// serve: a table whose primary index is both torn *and* incomplete, where the
/// rows survive only as field text in the data file. Extraction happens
/// outside this crate; this is the part that has to go through the real
/// schema, so what lands is a row the app can read rather than bytes that
/// merely look right.
///
/// Inserts are by id and skip what is already present, so a re-run after a
/// partial restore adds only the difference.
pub async fn restore_items_from_json(
    target: &Path,
    json: &str,
) -> worktable::eyre::Result<(usize, usize)> {
    use app_schema::project_item::{
        ProjectItemPersistenceEngine, ProjectItemRow, ProjectItemWorkTable,
    };

    #[derive(serde::Deserialize)]
    struct Recovered {
        #[serde(rename = "projectId")]
        project_id: String,
        title: String,
        status: String,
    }

    let parsed: std::collections::BTreeMap<String, Recovered> = serde_json::from_str(json)?;
    let config = DiskConfig::new_with_table_name(
        target.to_string_lossy().into_owned(),
        ProjectItemWorkTable::name_snake_case(),
        ProjectItemWorkTable::version(),
    );
    let engine = ProjectItemPersistenceEngine::new(config).await?;
    let table = ProjectItemWorkTable::load(engine).await?;

    let existing: std::collections::BTreeSet<String> = table
        .select_all()
        .execute()?
        .into_iter()
        .map(|row| row.id)
        .collect();

    let mut inserted = 0usize;
    let mut skipped = 0usize;
    /*
     * Position is a fresh per-project sequence, and that is a policy.
     *
     * The extractor cannot recover the owner's arrangement: `position` does
     * not survive a torn index, which is the whole reason this path exists.
     * Enumerating the parsed map instead handed out `position` in
     * lexicographic id order, across every project at once - an order nobody
     * chose, presented as though they had, and the item list sorts on it.
     *
     * A per-project sequence is still invented, but it is invented in one
     * obvious way: each project's rows come back contiguous and stable rather
     * than interleaved by id. The neighbouring comment refuses to guess
     * `priority` for the same reason; this says the same thing out loud
     * instead of leaving it to `BTreeMap`.
     */
    let mut next_position: std::collections::HashMap<String, u32> =
        std::collections::HashMap::new();
    for (id, item) in parsed {
        if existing.contains(&id) {
            skipped += 1;
            continue;
        }
        let slot = next_position.entry(item.project_id.clone()).or_default();
        let position = *slot;
        *slot = slot.saturating_add(1);
        let row = ProjectItemRow {
            id,
            project_id: item.project_id,
            title: item.title,
            status: item.status,
            position,
            reference: String::new(),
            // Recovered rows carry no ranking: the column postdates them, and
            // guessing an order is worse than letting every row read normal.
            priority: 0,
        };
        table
            .insert(row)
            .await
            .map_err(|error| worktable::eyre::eyre!("project_item: {error}"))?;
        inserted += 1;
    }
    table
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("project_item persistence failed: {error}"))?;
    Ok((inserted, skipped))
}

/// Rebuild `project_item` from its data file, omitting index entries whose row
/// bytes cannot be read.
///
/// The same shape as [`salvage_pull_request_index`], for the same reason and
/// against the same engine fault: the rows are intact in `.wt.data` and the
/// primary index points at least one of them at a bad offset, so every reader
/// that walks the index dies on that entry and the table reads as empty.
///
/// This is what stands between a torn index and a lost backlog. Every other
/// route was tried against four separate stores and each failed identically,
/// on the same row, at the same offset: `wt-migrate` reset the table,
/// `salvage-items` could not open it in either shape, and the migration
/// reported success while carrying nothing.
///
/// The source is never modified. Surviving rows are validated and written into
/// a brand-new table, and the skipped keys come back so an operator can see
/// what was lost before swapping anything into place.
pub async fn salvage_item_index(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<ItemSalvageReport> {
    use app_schema::project_item::{
        ProjectItemPersistenceEngine, ProjectItemRow, ProjectItemWorkTable,
    };
    use nagoya::io::Read as _;

    type StoredItem = <ProjectItemRow as StorableRow>::WrappedRow;

    let table_path = source.join("project_item");
    let mut primary = <SpaceIndexUnsized<String, { INNER_PAGE_SIZE as u32 }, { PAGE_SIZE as u32 }> as SpaceIndexOps<
        String,
    >>::primary_from_table_files_path(
        table_path.to_string_lossy().into_owned(),
        ProjectItemWorkTable::version(),
    )
    .await?;
    let primary_index = primary.parse_indexset().await?;
    let mut data_file = worktable::fsx::open_read_only(table_path.join(".wt.data")).await?;
    let mut rows = BTreeMap::new();
    let mut skipped = Vec::new();
    /*
     * The index is walked first, and it is not trusted to be complete.
     *
     * On the store this verb was written for, the index held 61 entries for a
     * table whose data file carries several hundred rows, and every one of the
     * 61 failed validation. An index-only recovery therefore returns nothing
     * while the rows sit intact on disk, which is the worst possible answer:
     * it looks like the data is gone.
     *
     * So whatever the index yields is a starting point, and the data file is
     * then swept independently below.
     */
    for (id, link) in primary_index.iter() {
        if worktable::data_bucket::seek_by_link::<{ PAGE_SIZE as u32 }>(&mut data_file, link)
            .await
            .is_err()
        {
            skipped.push(id.clone());
            continue;
        }
        let mut bytes = vec![0u8; link.length as usize];
        if data_file.read_exact(&mut bytes).await.is_err() {
            skipped.push(id.clone());
            continue;
        }
        let Ok(stored) = rkyv::from_bytes::<StoredItem, rkyv::rancor::Error>(&bytes) else {
            skipped.push(id.clone());
            continue;
        };
        if stored.is_deleted() || stored.is_ghosted() || stored.is_vacuumed() {
            skipped.push(id.clone());
            continue;
        }
        let row = stored.get_inner();
        // A key that points at another row's bytes is the tear itself. Keeping
        // it would move one item's title onto another item's id.
        if row.id != *id {
            skipped.push(id.clone());
            continue;
        }
        rows.insert(id.clone(), row);
    }
    drop(primary);

    /*
     * Then the data file itself, independently of the index.
     *
     * The scan moves the *end* of the candidate slice, not just the start.
     *
     * rkyv serialises leaves first and puts the root at the very end of the
     * archive, so `from_bytes` only succeeds when the slice it is handed ends
     * exactly where a root ends. An earlier version swept `&bytes[offset..]`,
     * every slice of which ends at EOF: advancing `offset` changed only how
     * much data preceded the one root at the end of the file, so the sweep
     * recovered the last archive and nothing else. A five-row table came back
     * with one row, reported as a successful salvage - which is the worst
     * possible answer for recovery code, because the operator swaps the store
     * on the strength of that report.
     *
     * So: for each candidate end, try the decodes that could finish there.
     * Alignment is not assumed and no stride is guessed; validation is what
     * rejects a slice that is not a row, because a wrong stride silently
     * recovers a fraction of the table and calls it the whole thing.
     */
    {
        let bytes = nagoya::io::read(table_path.join(".wt.data")).await?;
        /*
         * Bounded twice, because the search is quadratic in the window.
         *
         * `MAX_ROW_BYTES` caps how far back a candidate root can begin, and
         * rkyv archives are aligned, so the start only has to be tried on
         * `ALIGN` boundaries. Without the stride a five-row table took 34
         * seconds; a real store carries hundreds of rows and the sweep has to
         * finish while an operator is waiting. The end offset is still tried
         * at every byte, because that is where the root actually is and a
         * missed end is a lost row.
         */
        const MAX_ROW_BYTES: usize = 8 * 1024;
        const ALIGN: usize = 8;
        for end in (1..=bytes.len()).rev() {
            let lowest = end.saturating_sub(MAX_ROW_BYTES);
            for start in (lowest..end).rev().filter(|start| start % ALIGN == 0) {
                let candidate = &bytes[start..end];
                let Ok(stored) = rkyv::from_bytes::<StoredItem, rkyv::rancor::Error>(candidate)
                else {
                    continue;
                };
                if stored.is_deleted() || stored.is_ghosted() || stored.is_vacuumed() {
                    continue;
                }
                let row = stored.get_inner();
                // The id convention is the only check that a decode landed on
                // a real row rather than on plausible-looking bytes.
                if row.id.starts_with("item-") && !row.project_id.is_empty() {
                    rows.entry(row.id.clone()).or_insert(row);
                    // This slice was a row, so nothing shorter ending here is.
                    break;
                }
            }
        }
    }

    let projects = rows
        .values()
        .map(|row| row.project_id.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .len();

    let open = |dir: &Path| {
        let config = DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            ProjectItemWorkTable::name_snake_case(),
            ProjectItemWorkTable::version(),
        );
        async move {
            let engine = ProjectItemPersistenceEngine::new(config).await?;
            ProjectItemWorkTable::load(engine).await
        }
    };

    let fresh = open(target).await?;
    let recovered = rows.len();
    for row in rows.into_values() {
        fresh
            .insert(row)
            .await
            .map_err(|error| worktable::eyre::eyre!("project_item: {error}"))?;
    }
    fresh
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("project_item persistence failed: {error}"))?;

    Ok(ItemSalvageReport {
        rows: recovered,
        projects,
        skipped,
    })
}

/// Rebuild the pull-request table while omitting primary-index entries whose
/// row bytes are corrupt.
///
/// The source is never modified. Every surviving row is validated and written
/// into a brand-new table, and the skipped primary keys are returned for an
/// operator to inspect before swapping anything into place.
pub async fn salvage_pull_request_index(
    source: &Path,
    target: &Path,
) -> worktable::eyre::Result<PullRequestSalvageReport> {
    rebuild_pull_request_index(source, target, true).await
}

async fn rebuild_pull_request_index(
    source: &Path,
    target: &Path,
    skip_corrupt: bool,
) -> worktable::eyre::Result<PullRequestSalvageReport> {
    use app_schema::pull_request::{
        PullRequestPersistenceEngine, PullRequestRow, PullRequestWorkTable,
    };
    use nagoya::io::Read as _;

    type StoredPullRequest = <PullRequestRow as StorableRow>::WrappedRow;

    let table_path = source.join("pull_request");
    let mut primary = <SpaceIndexUnsized<String, { INNER_PAGE_SIZE as u32 }, { PAGE_SIZE as u32 }> as SpaceIndexOps<
        String,
    >>::primary_from_table_files_path(
        table_path.to_string_lossy().into_owned(),
        PullRequestWorkTable::version(),
    )
    .await?;
    let primary_index = primary.parse_indexset().await?;
    let mut data_file = worktable::fsx::open_read_only(table_path.join(".wt.data")).await?;
    let mut rows = BTreeMap::new();
    let mut skipped = Vec::new();
    for (id, link) in primary_index.iter() {
        if let Err(error) =
            worktable::data_bucket::seek_by_link::<{ PAGE_SIZE as u32 }>(&mut data_file, link).await
        {
            if skip_corrupt {
                skipped.push(id.clone());
                continue;
            }
            return Err(error.into());
        }
        let mut bytes = vec![0u8; link.length as usize];
        if let Err(error) = data_file.read_exact(&mut bytes).await {
            if skip_corrupt {
                skipped.push(id.clone());
                continue;
            }
            return Err(error.into());
        }
        let stored = match rkyv::from_bytes::<StoredPullRequest, rkyv::rancor::Error>(&bytes) {
            Ok(stored) => stored,
            Err(_) if skip_corrupt => {
                skipped.push(id.clone());
                continue;
            }
            Err(error) => {
                return Err(worktable::eyre::eyre!(
                    "pull request {id} at {link:?} failed row validation: {error}"
                ));
            }
        };
        if stored.is_deleted() || stored.is_ghosted() || stored.is_vacuumed() {
            if skip_corrupt {
                skipped.push(id.clone());
                continue;
            }
            return Err(worktable::eyre::eyre!(
                "pull request {id} points to a deleted, ghosted, or vacuumed row"
            ));
        }
        let row = stored.get_inner();
        if row.id != *id {
            if skip_corrupt {
                skipped.push(id.clone());
                continue;
            }
            return Err(worktable::eyre::eyre!(
                "primary key {id} points to row {}",
                row.id
            ));
        }
        rows.insert(id.clone(), row);
    }
    drop(primary);

    let open = |dir: &Path| {
        let config = DiskConfig::new_with_table_name(
            dir.to_string_lossy().into_owned(),
            PullRequestWorkTable::name_snake_case(),
            PullRequestWorkTable::version(),
        );
        async move {
            let engine = PullRequestPersistenceEngine::new(config).await?;
            PullRequestWorkTable::load(engine).await
        }
    };

    let fresh = open(target).await?;
    for row in rows.values().cloned() {
        fresh
            .insert(row)
            .await
            .map_err(|error| worktable::eyre::eyre!("pull_request: {error}"))?;
    }
    fresh
        .wait_for_ops()
        .await
        .map_err(|error| worktable::eyre::eyre!("pull_request persistence failed: {error}"))?;

    let recovered = fresh.select_all().execute()?.len();
    if recovered != rows.len() {
        return Err(worktable::eyre::eyre!(
            "verification counted {recovered} row(s), but recovery read {}",
            rows.len()
        ));
    }
    let mut expected_by_project: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for row in rows.values() {
        expected_by_project
            .entry(row.project_id.clone())
            .or_default()
            .insert(row.id.clone());
    }
    for (project_id, expected) in &expected_by_project {
        let found: BTreeSet<String> = fresh
            .select_by_project_id(project_id.clone())
            .execute()?
            .into_iter()
            .map(|row| row.id)
            .collect();
        if found != *expected {
            return Err(worktable::eyre::eyre!(
                "rebuilt pr_project_idx returned {} row(s) for {project_id}, expected {}",
                found.len(),
                expected.len()
            ));
        }
    }
    fresh
        .close()
        .await
        .map_err(|error| worktable::eyre::eyre!("could not close rebuilt pull_request: {error}"))?;

    Ok(PullRequestSalvageReport {
        rows: recovered,
        projects: expected_by_project.len(),
        skipped,
    })
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    use app_schema::message::{MessagePersistenceEngine, MessageRow, MessageWorkTable};
    use app_schema::project::{ProjectPersistenceEngine, ProjectRow, ProjectWorkTable};
    use app_schema::pull_request::{
        PullRequestPersistenceEngine, PullRequestRow, PullRequestWorkTable,
    };

    #[test]
    fn rebuild_store_repairs_a_secondary_index_rejected_by_strict_load() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary rebuild store");
            let source = root.path().join("source");
            let target = root.path().join("target");
            let empty = root.path().join("empty");

            let open = |dir: &Path| {
                let config = DiskConfig::new_with_table_name(
                    dir.to_string_lossy().into_owned(),
                    ProjectWorkTable::name_snake_case(),
                    ProjectWorkTable::version(),
                );
                async move {
                    let engine = ProjectPersistenceEngine::new(config).await?;
                    ProjectWorkTable::load(engine).await
                }
            };

            let table = open(&source).await.expect("source project table");
            table
                .insert(ProjectRow {
                    id: "project-1".into(),
                    name: "kept".into(),
                    status: "active".into(),
                    position: 1,
                    dirs: "[]".into(),
                    pinned: false,
                    moderator_enabled: false,
                    forked_from: String::new(),
                    last_activity_at: "2026-09-04T00:00:00Z".into(),
                })
                .await
                .expect("project inserts");
            table.close().await.expect("source project closes");

            let empty_table = open(&empty).await.expect("empty project table");
            empty_table.close().await.expect("empty project closes");
            std::fs::copy(
                empty.join("project/status_idx.wt.idx"),
                source.join("project/status_idx.wt.idx"),
            )
            .expect("replace the secondary index with a valid but stale one");

            let error = open(&source)
                .await
                .expect_err("strict load must reject a missing secondary entry");
            assert!(error.to_string().contains("status_idx"));

            assert_eq!(
                rebuild_store(&source, &target)
                    .await
                    .expect("recovery rebuild succeeds"),
                vec![("project".to_string(), 1)]
            );

            let rebuilt = open(&target)
                .await
                .expect("rebuilt store passes strict load");
            assert_eq!(
                rebuilt
                    .select_by_status("active".into())
                    .execute()
                    .expect("rebuilt secondary index selects")
                    .len(),
                1
            );
            rebuilt.close().await.expect("rebuilt project closes");
        });
    }

    fn item(id: &str, project_id: &str) -> ProjectItemRow {
        ProjectItemRow {
            id: id.into(),
            project_id: project_id.into(),
            title: format!("title for {id}"),
            status: "planning".into(),
            position: 0,
            reference: String::new(),
            priority: 0,
        }
    }

    /*
     * The index-independent sweep has to find every row, not just the last.
     *
     * This is the case the fallback exists for: hundreds of rows sitting in
     * `.wt.data` with a primary index that cannot be walked. Recovering a
     * fraction while reporting success is worse than failing outright,
     * because the operator swaps the store on the strength of the report.
     */
    #[test]
    fn the_data_file_sweep_recovers_every_row_a_torn_index_hides() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary recovery store");
            let source = root.path().join("source");
            let target = root.path().join("target");
            let config = DiskConfig::new_with_table_name(
                source.to_string_lossy().into_owned(),
                ProjectItemWorkTable::name_snake_case(),
                ProjectItemWorkTable::version(),
            );
            let engine = ProjectItemPersistenceEngine::new(config)
                .await
                .expect("engine");
            let table = ProjectItemWorkTable::load(engine).await.expect("table");
            for (id, project) in [
                ("item-one", "proj-1"),
                ("item-two", "proj-1"),
                ("item-three", "proj-2"),
                ("item-four", "proj-2"),
                ("item-five", "proj-3"),
            ] {
                table.insert(item(id, project)).await.expect("row inserts");
            }
            table.close().await.expect("source closes cleanly");

            /*
             * The index is emptied rather than mangled, which is the shape the
             * store this verb was written for actually had: a primary that parses
             * and simply does not account for the rows still in `.wt.data`. A
             * corrupt index fails to parse and never reaches the sweep at all.
             */
            let index = source.join("project_item/primary.wt.idx");
            let empty = tempfile::tempdir().expect("temporary empty store");
            let config = DiskConfig::new_with_table_name(
                empty.path().to_string_lossy().into_owned(),
                ProjectItemWorkTable::name_snake_case(),
                ProjectItemWorkTable::version(),
            );
            let engine = ProjectItemPersistenceEngine::new(config)
                .await
                .expect("empty engine");
            let table = ProjectItemWorkTable::load(engine)
                .await
                .expect("empty table");
            table.close().await.expect("empty store closes");
            std::fs::copy(empty.path().join("project_item/primary.wt.idx"), &index)
                .expect("primary index is replaced with one that knows nothing");

            let report = salvage_item_index(&source, &target)
                .await
                .expect("salvage succeeds");

            assert_eq!(
                report.rows, 5,
                "every row in the data file has to come back, not only the last archive"
            );
        });
    }

    fn task(id: &str, project_id: &str) -> TaskLogRow {
        TaskLogRow {
            id: id.into(),
            tool_call_id: String::new(),
            project_id: project_id.into(),
            item_id: String::new(),
            label: "probe".into(),
            tool: "Bash".into(),
            ok: 1,
            output: "ok".into(),
            duration_ms: 1,
            exit_code: 0,
            finished_at: "2026-08-04T00:00:00Z".into(),
        }
    }

    fn message(id: &str, project_id: &str) -> MessageRow {
        MessageRow {
            id: id.into(),
            project_id: project_id.into(),
            item_id: String::new(),
            author: "user".into(),
            agent: "codex".into(),
            moderation: String::new(),
            model: "gpt-5".into(),
            permission: "workspace-write".into(),
            usage: String::new(),
            stop: "end_turn".into(),
            exit_code: 0,
            body: format!("body for {id}"),
            created_at: "2026-08-04T00:00:00Z".into(),
        }
    }

    fn pull_request(id: &str, project_id: &str) -> PullRequestRow {
        PullRequestRow {
            id: id.into(),
            project_id: project_id.into(),
            url: format!("https://github.com/pathscale/AgencyZero/pull/{id}"),
            repo: "pathscale/AgencyZero".into(),
            number: 1,
            branch: "fix/recovery".into(),
            state: "OPEN".into(),
            additions: 3,
            deletions: 1,
            ci: "pass".into(),
            dismissed: false,
            updated_at: "2026-08-06T00:00:00Z".into(),
        }
    }

    #[test]
    fn an_intact_secondary_index_recovers_every_row_from_a_torn_primary() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary recovery store");
            let source = root.path().join("source");
            let target = root.path().join("target");
            let config = DiskConfig::new_with_table_name(
                source.to_string_lossy().into_owned(),
                TaskLogWorkTable::name_snake_case(),
                TaskLogWorkTable::version(),
            );
            let engine = TaskLogPersistenceEngine::new(config).await.expect("engine");
            let table = TaskLogWorkTable::load(engine).await.expect("table");
            table
                .insert(task("log-1", "proj-1"))
                .await
                .expect("first row");
            table
                .insert(task("log-2", "proj-1"))
                .await
                .expect("second row");
            table
                .insert(task("log-3", "proj-2"))
                .await
                .expect("third row");
            table.close().await.expect("source closes cleanly");

            std::fs::write(source.join("task_log/primary.wt.idx"), b"torn primary")
                .expect("primary index is made unreadable");

            let report = recover_task_log_index(&source, &target)
                .await
                .expect("secondary-index recovery succeeds");
            assert_eq!(
                report,
                TaskLogRecoveryReport {
                    rows: 3,
                    projects: 2,
                }
            );

            let config = DiskConfig::new_with_table_name(
                target.to_string_lossy().into_owned(),
                TaskLogWorkTable::name_snake_case(),
                TaskLogWorkTable::version(),
            );
            let engine = TaskLogPersistenceEngine::new(config)
                .await
                .expect("rebuilt engine");
            let rebuilt = TaskLogWorkTable::load(engine).await.expect("rebuilt table");
            let mut ids: Vec<String> = rebuilt
                .select_all()
                .execute()
                .expect("rebuilt rows")
                .into_iter()
                .map(|row| row.id)
                .collect();
            ids.sort();
            assert_eq!(ids, vec!["log-1", "log-2", "log-3"]);
            rebuilt.close().await.expect("rebuilt table closes");
        });
    }

    #[test]
    fn task_log_recovery_refuses_a_corrupt_v3_data_page() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary recovery store");
            let source = root.path().join("source");
            let target = root.path().join("target");
            let config = DiskConfig::new_with_table_name(
                source.to_string_lossy().into_owned(),
                TaskLogWorkTable::name_snake_case(),
                TaskLogWorkTable::version(),
            );
            let engine = TaskLogPersistenceEngine::new(config).await.expect("engine");
            let table = TaskLogWorkTable::load(engine).await.expect("table");
            let id = "log-corrupt".to_string();
            let primary_key = table.insert(task(&id, "proj-1")).await.expect("row");
            let link = table
                .0
                .primary_index
                .pk_map
                .get_value(&primary_key)
                .expect("primary link")
                .0;
            table.close().await.expect("source closes cleanly");

            let data_path = source.join("task_log/.wt.data");
            let page_id: u32 = link.page_id.into();
            let byte_offset = u64::from(page_id) * PAGE_SIZE as u64
                + GENERAL_HEADER_SIZE as u64
                + u64::from(link.offset);
            {
                use std::io::{Seek, SeekFrom, Write};

                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .open(data_path)
                    .expect("data file");
                file.seek(SeekFrom::Start(byte_offset)).expect("row offset");
                file.write_all(&vec![0; link.length as usize])
                    .expect("corrupt row bytes");
                file.sync_all().expect("corruption reaches disk");
            }
            std::fs::write(source.join("task_log/primary.wt.idx"), b"torn primary")
                .expect("primary index is made unreadable");

            let error = recover_task_log_index(&source, &target)
                .await
                .expect_err("recovery must reject a corrupt row reached through project_idx");
            let reason = format!("{error:#}");
            assert!(
                reason.contains("v3 data page checksum"),
                "unexpected recovery refusal: {reason}"
            );
        });
    }

    #[test]
    fn an_intact_primary_recovers_every_message_from_a_torn_secondary() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary recovery store");
            let source = root.path().join("source");
            let target = root.path().join("target");
            let config = DiskConfig::new_with_table_name(
                source.to_string_lossy().into_owned(),
                MessageWorkTable::name_snake_case(),
                MessageWorkTable::version(),
            );
            let engine = MessagePersistenceEngine::new(config).await.expect("engine");
            let table = MessageWorkTable::load(engine).await.expect("table");
            table
                .insert(message("msg-1", "proj-1"))
                .await
                .expect("first row");
            table
                .insert(message("msg-2", "proj-1"))
                .await
                .expect("second row");
            table
                .insert(message("msg-3", "proj-2"))
                .await
                .expect("third row");
            table.close().await.expect("source closes cleanly");

            std::fs::write(source.join("message/project_idx.wt.idx"), b"torn secondary")
                .expect("secondary index is made unreadable");

            let report = recover_message_index(&source, &target)
                .await
                .expect("primary-index recovery succeeds");
            assert_eq!(
                report,
                MessageRecoveryReport {
                    rows: 3,
                    projects: 2,
                }
            );

            let config = DiskConfig::new_with_table_name(
                target.to_string_lossy().into_owned(),
                MessageWorkTable::name_snake_case(),
                MessageWorkTable::version(),
            );
            let engine = MessagePersistenceEngine::new(config)
                .await
                .expect("rebuilt engine");
            let rebuilt = MessageWorkTable::load(engine).await.expect("rebuilt table");
            let mut ids: Vec<String> = rebuilt
                .select_all()
                .execute()
                .expect("rebuilt rows")
                .into_iter()
                .map(|row| row.id)
                .collect();
            ids.sort();
            assert_eq!(ids, vec!["msg-1", "msg-2", "msg-3"]);
            assert_eq!(
                rebuilt
                    .select_by_project_id("proj-1".into())
                    .execute()
                    .expect("rebuilt secondary index")
                    .len(),
                2
            );
            rebuilt.close().await.expect("rebuilt table closes");
        });
    }

    #[test]
    fn an_intact_primary_recovers_every_pull_request_from_a_torn_secondary() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary recovery store");
            let source = root.path().join("source");
            let target = root.path().join("target");
            let config = DiskConfig::new_with_table_name(
                source.to_string_lossy().into_owned(),
                PullRequestWorkTable::name_snake_case(),
                PullRequestWorkTable::version(),
            );
            let engine = PullRequestPersistenceEngine::new(config)
                .await
                .expect("engine");
            let table = PullRequestWorkTable::load(engine).await.expect("table");
            table
                .insert(pull_request("pr-1", "proj-1"))
                .await
                .expect("first row");
            table
                .insert(pull_request("pr-2", "proj-1"))
                .await
                .expect("second row");
            table
                .insert(pull_request("pr-3", "proj-2"))
                .await
                .expect("third row");
            table.close().await.expect("source closes cleanly");

            std::fs::write(
                source.join("pull_request/pr_project_idx.wt.idx"),
                b"torn secondary",
            )
            .expect("secondary index is made unreadable");

            let report = recover_pull_request_index(&source, &target)
                .await
                .expect("primary-index recovery succeeds");
            assert_eq!(
                report,
                PullRequestRecoveryReport {
                    rows: 3,
                    projects: 2,
                }
            );

            let config = DiskConfig::new_with_table_name(
                target.to_string_lossy().into_owned(),
                PullRequestWorkTable::name_snake_case(),
                PullRequestWorkTable::version(),
            );
            let engine = PullRequestPersistenceEngine::new(config)
                .await
                .expect("rebuilt engine");
            let rebuilt = PullRequestWorkTable::load(engine)
                .await
                .expect("rebuilt table");
            let mut ids: Vec<String> = rebuilt
                .select_all()
                .execute()
                .expect("rebuilt rows")
                .into_iter()
                .map(|row| row.id)
                .collect();
            ids.sort();
            assert_eq!(ids, vec!["pr-1", "pr-2", "pr-3"]);
            assert_eq!(
                rebuilt
                    .select_by_project_id("proj-1".into())
                    .execute()
                    .expect("rebuilt secondary index")
                    .len(),
                2
            );
            rebuilt.close().await.expect("rebuilt table closes");
        });
    }

    #[test]
    fn pull_request_salvage_reports_and_omits_a_corrupt_row() {
        nagoya::block_on(async {
            let root = tempfile::tempdir().expect("temporary recovery store");
            let source = root.path().join("source");
            let strict_target = root.path().join("strict-target");
            let salvage_target = root.path().join("salvage-target");
            let config = DiskConfig::new_with_table_name(
                source.to_string_lossy().into_owned(),
                PullRequestWorkTable::name_snake_case(),
                PullRequestWorkTable::version(),
            );
            let engine = PullRequestPersistenceEngine::new(config)
                .await
                .expect("engine");
            let table = PullRequestWorkTable::load(engine).await.expect("table");
            table
                .insert(pull_request("pr-good-1", "proj-1"))
                .await
                .expect("first row");
            table
                .insert(pull_request("pr-corrupt", "proj-1"))
                .await
                .expect("corrupt row");
            table
                .insert(pull_request("pr-good-2", "proj-2"))
                .await
                .expect("third row");
            table.close().await.expect("source closes cleanly");

            let table_path = source.join("pull_request");
            let mut primary = <SpaceIndexUnsized<
                String,
                { INNER_PAGE_SIZE as u32 },
                { PAGE_SIZE as u32 },
            > as SpaceIndexOps<String>>::primary_from_table_files_path(
                table_path.to_string_lossy().into_owned(),
                PullRequestWorkTable::version(),
            )
            .await
            .expect("primary index");
            let primary_index = primary.parse_indexset().await.expect("primary rows");
            let corrupt_link = primary_index
                .iter()
                .find_map(|(id, link)| (id == "pr-corrupt").then_some(link))
                .expect("corrupt row link");
            drop(primary);

            let data_path = source.join("pull_request/.wt.data");
            let page_id: u32 = corrupt_link.page_id.into();
            let byte_offset = u64::from(page_id) * PAGE_SIZE as u64
                + GENERAL_HEADER_SIZE as u64
                + u64::from(corrupt_link.offset);
            {
                use std::io::{Seek, SeekFrom, Write};

                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .open(data_path)
                    .expect("data file");
                file.seek(SeekFrom::Start(byte_offset)).expect("row offset");
                file.write_all(&vec![0; corrupt_link.length as usize])
                    .expect("corrupt row bytes");
                file.sync_all().expect("corruption reaches disk");
            }

            let _ = recover_pull_request_index(&source, &strict_target)
                .await
                .expect_err("strict recovery refuses the corrupt row");
            let report = salvage_pull_request_index(&source, &salvage_target)
                .await
                .expect("salvage keeps valid rows");
            assert_eq!(
                report,
                PullRequestSalvageReport {
                    rows: 2,
                    projects: 2,
                    skipped: vec!["pr-corrupt".into()],
                }
            );

            let config = DiskConfig::new_with_table_name(
                salvage_target.to_string_lossy().into_owned(),
                PullRequestWorkTable::name_snake_case(),
                PullRequestWorkTable::version(),
            );
            let engine = PullRequestPersistenceEngine::new(config)
                .await
                .expect("rebuilt engine");
            let rebuilt = PullRequestWorkTable::load(engine)
                .await
                .expect("rebuilt table");
            let mut ids: Vec<String> = rebuilt
                .select_all()
                .execute()
                .expect("rebuilt rows")
                .into_iter()
                .map(|row| row.id)
                .collect();
            ids.sort();
            assert_eq!(ids, vec!["pr-good-1", "pr-good-2"]);
            rebuilt.close().await.expect("rebuilt table closes");
        });
    }
}

/// Carry a store from `source` to `target`.
///
/// `target` is created and only written to. `source` is only read.
///
/// A table already at the current version is copied rather than migrated, which
/// is what makes this safe to run twice: the engine reports that case as
/// `Unsupported version: N`, having no hop from the version it is already at.
///
/// # Errors
/// When a directory cannot be read or written. A failure leaves `source`
/// untouched, so the caller can retry or fall back to starting clean.
pub async fn carry_forward(
    source: &Path,
    target: &Path,
    stored: &str,
    current: &str,
) -> worktable::eyre::Result<Report> {
    nagoya::io::create_dir_all(target).await?;
    let safe = unchanged(stored, current);
    let mut report = Report::default();

    for table in columns_by_table(current).into_keys() {
        let from = source.join(&table);
        if !from.exists() {
            // Nothing on disk yet, so nothing is lost by leaving it out.
            continue;
        }
        if safe.contains(&table) {
            /*
             * Recorded, not propagated. The per-table isolation that this
             * crate was fixed for once already lived only inside the migrate
             * branch below, so a table that could not be *copied* still ended
             * the walk and took every table after it alphabetically. That is
             * the same loss, one branch over: an unreadable `agent_io_row`
             * sorts first and would cost `message`, `project` and the rest.
             */
            match copy_dir(&from, &target.join(&table)) {
                Ok(()) => report.copied.push(table),
                Err(error) => {
                    let _ = nagoya::io::remove_dir_all(target.join(&table)).await;
                    report
                        .failed
                        .push((table.clone(), format!("could not copy: {error}")));
                    report.reset.push(table);
                }
            }
            continue;
        }
        if MIGRATABLE.contains(&table.as_str()) {
            match MigratorEngine::migrate(
                &source.to_string_lossy(),
                &target.to_string_lossy(),
                &Context,
            )
            .await
            {
                Ok(_) => {
                    /*
                     * The engine cannot tell a v2 row misread as v1 from a real
                     * v1 row — there is no per-row version — so a mixed-shape
                     * source comes out with some rows field-shifted: a project
                     * id where the item id belongs, a title where the project
                     * belongs. Those are checkable facts, so check them, and a
                     * row that fails is dropped and counted rather than kept as
                     * data. Losing a garbled row is a report line; keeping it
                     * is a store nobody can trust.
                     */
                    // Same rule: a scrub that fails is this table's problem.
                    match scrub_items(target).await {
                        Ok(dropped) => {
                            if dropped > 0 {
                                report.dropped.push((table.clone(), dropped));
                            }
                            report.migrated.push(table);
                        }
                        Err(error) => {
                            let _ = nagoya::io::remove_dir_all(target.join(&table)).await;
                            report
                                .failed
                                .push((table.clone(), format!("could not scrub: {error}")));
                            report.reset.push(table);
                        }
                    }
                }
                /*
                 * `Unsupported version` used to be caught here and answered by
                 * copying the table verbatim, on the reading that it was
                 * already current and a re-run should be harmless.
                 *
                 * A re-run is already harmless: an unchanged table never
                 * reaches the engine at all, because the fingerprint diff
                 * copies it above. So the only way to arrive here is with a
                 * table whose columns *have* changed and a version the engine
                 * has no hop for, and copying that is the field-shift this
                 * crate exists to prevent, performed by the migration and
                 * reported as `copied`.
                 *
                 * It is armed today rather than hypothetical: the generated
                 * engine stamps its target version 2, so every store that has
                 * already been carried forward once now answers 2, and the
                 * next column added to this table would land exactly here.
                 *
                 * So it falls through to salvage below with everything else.
                 */
                /*
                 * One table that cannot be engine-migrated must not cost the
                 * others, and it must not cost its own readable rows either.
                 *
                 * The engine is all-or-nothing per table and a mixed-shape
                 * table defeats it: rows written on both sides of a schema
                 * change, no per-row version, so any single reading misreads
                 * one generation and the duplicate keys the misreads produce
                 * abort the run. That abort once took the transcripts, task
                 * log and projects with it (tables walked alphabetically),
                 * and its partial output was left behind as data.
                 *
                 * So: delete the partial output, then salvage. The table is
                 * read through both shapes, each pass keeps only rows that
                 * read sane, and the union carries forward. Only what is
                 * unreadable in both shapes is lost, and it is counted.
                 */
                Err(error) => {
                    let _ = nagoya::io::remove_dir_all(target.join(&table)).await;
                    match salvage_items(source, target).await {
                        Ok((salvaged, _, unreadable)) if salvaged > 0 => {
                            if unreadable > 0 {
                                report.dropped.push((table.clone(), unreadable));
                            }
                            report.failed.push((
                                table.clone(),
                                format!(
                                    "engine migration failed ({error}); salvaged {salvaged} \
                                     row(s) by two-shape reading instead"
                                ),
                            ));
                            report.migrated.push(table);
                        }
                        salvage => {
                            if let Err(salvage_error) = salvage {
                                let _ = nagoya::io::remove_dir_all(target.join(&table)).await;
                                report.failed.push((
                                    table.clone(),
                                    format!("{error}; salvage also failed: {salvage_error}"),
                                ));
                            } else {
                                report.failed.push((table.clone(), error.to_string()));
                            }
                            report.reset.push(table);
                        }
                    }
                }
            }
            continue;
        }
        report.reset.push(table);
    }

    Ok(report)
}

/// Copy a directory, contents and all.
fn copy_dir(from: &Path, to: &Path) -> worktable::eyre::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let source = entry.path();
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&source, &target)?;
        } else {
            std::fs::copy(&source, &target)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD: &str =
        "kv(key,value);project(id,name);project_item(id,project_id,title,status,position);";
    const NEW: &str = "kv(key,value);project(id,name);project_item(id,project_id,title,status,position,reference);";

    /// One column moved on one table, and only that table needs any work.
    #[test]
    fn only_the_changed_table_needs_migrating() {
        let safe = unchanged(OLD, NEW);
        assert_eq!(safe, vec!["kv".to_string(), "project".to_string()]);
        assert!(!safe.contains(&"project_item".to_string()));
    }

    /// A table added since the store was written has no rows on disk, so there
    /// is nothing to carry and nothing to report as lost.
    #[test]
    fn a_brand_new_table_is_not_treated_as_a_loss() {
        assert_eq!(
            unchanged("kv(key,value);", "kv(key,value);pull_request(id,url);"),
            vec!["kv".to_string()]
        );
    }

    /// Reordering columns changes the on-disk layout as much as adding one, so
    /// it must not read as unchanged.
    #[test]
    fn a_reordered_column_list_is_a_change() {
        assert!(unchanged("t(a,b);", "t(b,a);").is_empty());
    }

    /// A fingerprint this code cannot parse must not produce a confident
    /// "unchanged": being wrong there means reading rows through the wrong
    /// layout, which is the failure the fingerprint exists to catch.
    #[test]
    fn an_unparseable_entry_is_skipped_rather_than_guessed_at() {
        assert!(columns_by_table("garbage without parens;").is_empty());
        assert!(unchanged("t(a);", "garbage;").is_empty());
    }

    /*
     * The target shape is restated in this crate, so it can drift from the one
     * the app writes. If it does, a migration produces rows the app then
     * misreads, which is the original bug wearing a migration as a disguise.
     * Exhaustive on both sides, so a column added to either stops this
     * compiling in the commit that adds it.
     */
    #[test]
    fn the_target_matches_the_app() {
        let ProjectItemRow {
            id,
            project_id,
            title,
            status,
            position,
            reference,
            priority,
        } = ProjectItemRow {
            id: "i".into(),
            project_id: "p".into(),
            title: "t".into(),
            status: "new".into(),
            position: 1,
            reference: "36".into(),
            priority: 2,
        };
        let theirs = app_schema::project_item::ProjectItemRow {
            id,
            project_id,
            title,
            status,
            position,
            reference,
            priority,
        };
        assert_eq!(theirs.status, "new");
        assert_eq!(theirs.reference, "36");
        assert_eq!(theirs.priority, 2);
    }

    /// Same drift check for the rebuild verb's restated `task_log`.
    #[test]
    fn the_task_log_matches_the_app() {
        let TaskLogRow {
            id,
            tool_call_id,
            project_id,
            item_id,
            label,
            tool,
            ok,
            output,
            duration_ms,
            exit_code,
            finished_at,
        } = TaskLogRow {
            id: "log-1".into(),
            tool_call_id: String::new(),
            project_id: "proj-1".into(),
            item_id: String::new(),
            label: "l".into(),
            tool: "Bash".into(),
            ok: 1,
            output: "o".into(),
            duration_ms: -1,
            exit_code: 0,
            finished_at: "2026-08-01T00:00:00Z".into(),
        };
        let theirs = app_schema::task_log::TaskLogRow {
            id,
            tool_call_id,
            project_id,
            item_id,
            label,
            tool,
            ok,
            output,
            duration_ms,
            exit_code,
            finished_at,
        };
        assert_eq!(theirs.tool, "Bash");
        assert_eq!(theirs.ok, 1);
    }
}

#[cfg(test)]
mod scrub_tests {
    use super::*;

    fn item(id: &str, project: &str) -> ProjectItemRow {
        ProjectItemRow {
            id: id.into(),
            project_id: project.into(),
            title: "a title".into(),
            status: "pending".into(),
            position: 0,
            reference: String::new(),
            priority: NORMAL_PRIORITY,
        }
    }

    /*
     * The debris this guards against is real: the live store held a row whose
     * id slot carried a project id and whose title slot carried a status,
     * written by the engine reading a v2 row through the v1 shape. The scrub
     * keeps every row that is shaped like an item — including task-manager
     * rows and unfamiliar statuses — and drops only what cannot be one.
     */
    #[test]
    fn shifted_debris_is_dropped_and_real_rows_survive() {
        nagoya::block_on(async {
            let dir = std::env::temp_dir().join(format!("wt-migrate-scrub-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("tmp dir");

            {
                let config = DiskConfig::new_with_table_name(
                    dir.to_string_lossy().into_owned(),
                    ProjectItemWorkTable::name_snake_case(),
                    ProjectItemWorkTable::version(),
                );
                let engine = ProjectItemPersistenceEngine::new(config)
                    .await
                    .expect("engine");
                let table = ProjectItemWorkTable::load(engine).await.expect("table");

                table
                    .insert(item("item-1", "proj-846b"))
                    .await
                    .expect("good row");
                table
                    .insert(item("item-2", "home-task-manager"))
                    .await
                    .expect("tm row");
                let mut odd = item("item-3", "proj-846b");
                odd.status = "someday-maybe".into();
                table.insert(odd).await.expect("odd status row");
                // The real debris shapes, verbatim from the incident.
                table
                    .insert(item("proj-6cf80cb0", "Recover the item list"))
                    .await
                    .expect("shifted row");
                table
                    .insert(item("ment)", "item-03fd09c6"))
                    .await
                    .expect("worse row");
                table.wait_for_ops().await.expect("items persist");
            }

            let dropped = scrub_items(&dir).await.expect("scrub");
            assert_eq!(dropped, 2, "exactly the two debris rows go");

            let config = DiskConfig::new_with_table_name(
                dir.to_string_lossy().into_owned(),
                ProjectItemWorkTable::name_snake_case(),
                ProjectItemWorkTable::version(),
            );
            let engine = ProjectItemPersistenceEngine::new(config)
                .await
                .expect("engine");
            let table = ProjectItemWorkTable::load(engine).await.expect("table");
            let mut kept: Vec<String> = table
                .select_all()
                .execute()
                .expect("rows")
                .into_iter()
                .map(|row| row.id)
                .collect();
            kept.sort();
            assert_eq!(kept, vec!["item-1", "item-2", "item-3"]);
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    /// `db`, `db.next-<stamp>` and `db.pre-migration-<stamp>` are three stores.
    ///
    /// They shared one lock file, because `with_extension` replaces everything
    /// after the last dot. So the documented recovery,
    /// `salvage-items db.pre-migration-X db`, locked the same file twice in one
    /// process and could never run: flock conflicts across open file
    /// descriptions even within a process. Both locks are taken here, in one
    /// process, which is exactly the case that used to fail.
    #[test]
    fn stores_that_share_a_stem_do_not_share_a_lock() {
        let dir = std::env::temp_dir().join(format!("wt-migrate-lock-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let live = super::lock_store(&dir.join("db")).expect("the live store locks");
        let kept = super::lock_store(&dir.join("db.pre-migration-20260801T000000Z"))
            .expect("a store with the same stem must lock separately");

        drop((live, kept));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_second_writer_gets_a_typed_busy_probe_with_owner_metadata() {
        let dir = std::env::temp_dir().join(format!(
            "wt-migrate-busy-lock-{}-{}",
            std::process::id(),
            uuid::Uuid::now_v7()
        ));
        let store = dir.join("db");

        let first = super::lock_store(&store).expect("the first writer owns the profile");
        let second = super::lock_store(&store).expect_err("a second writer must be refused");

        assert!(second.is_busy());
        let message = second.to_string();
        assert!(message.contains(&format!("pid={}", std::process::id())));
        assert!(message.contains("executable="));
        assert!(message.contains("another process holds the store"));

        drop(first);
        super::lock_store(&store).expect("the OS releases the lock with its owner");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A scratch profile directory, removed by the caller.
    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wt-migrate-{name}-{}-{}",
            std::process::id(),
            uuid::Uuid::now_v7()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("the scratch profile is created");
        dir
    }

    /// A directory standing in for a store, holding one identifying file.
    fn tree_with(path: &std::path::Path, contents: &str) {
        std::fs::create_dir_all(path).expect("the tree is created");
        std::fs::write(path.join("which"), contents).expect("the tree is identified");
    }

    fn which(path: &std::path::Path) -> String {
        std::fs::read_to_string(path.join("which")).unwrap_or_else(|_| "<absent>".into())
    }

    /// The shape a failed rollback leaves is the shape a completed promotion
    /// leaves, and the old fast path could not tell them apart. It took the v2
    /// data sitting at `store` for the promoted v3 tree and deleted the backup,
    /// which is the owner's only other copy.
    #[test]
    fn a_rolled_back_promotion_is_not_mistaken_for_a_completed_one() {
        let dir = scratch("rollback-shape");
        let store = dir.join("db");
        let paths = PageMigrationPaths::for_store(&store);

        // Exactly what the rollback branch leaves behind: v2 restored to the
        // live path, the backup still there, no stage, marker unmoved.
        tree_with(&store, "v2");
        tree_with(&paths.backup, "v2");
        write_migration_phase(&paths.state, "source-preserved").expect("the marker is written");

        let error = finish_page_format_promotion(&store, &paths)
            .expect_err("an unpromoted store must not have its backup deleted");
        assert!(
            error.to_string().contains("not the promoted v3 store"),
            "the refusal must say why: {error}"
        );
        assert!(paths.backup.is_dir(), "the only v2 copy must survive");
        assert_eq!(which(&store), "v2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same shape, but the tree really was promoted. The marker travels
    /// inside it, so this one is safe to finish and the backup is reclaimed.
    #[test]
    fn a_promoted_store_finishes_and_releases_its_backup() {
        let dir = scratch("promoted-shape");
        let store = dir.join("db");
        let paths = PageMigrationPaths::for_store(&store);

        tree_with(&store, "v3");
        write_promotion_marker(&store).expect("the promoted tree is marked");
        tree_with(&paths.backup, "v2");
        write_migration_phase(&paths.state, "source-preserved").expect("the marker is written");

        finish_page_format_promotion(&store, &paths).expect("a promoted store completes");
        assert!(!paths.backup.exists(), "the backup is reclaimed");
        assert_eq!(which(&store), "v3");
        assert_eq!(
            std::fs::read_to_string(&paths.state)
                .expect("the phase is readable")
                .trim(),
            "complete"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Dying between `rename(store -> backup)` and the marker's own rename left
    /// no marker, `store` absent and `backup` holding the data. That read as
    /// "nothing to do", and `migrate_page_format_v2` then refused forever
    /// because the backup existed: an unbootable profile with no way out.
    #[test]
    fn a_preserved_source_with_no_marker_is_recovered_rather_than_ignored() {
        let dir = scratch("no-marker");
        let store = dir.join("db");
        let paths = PageMigrationPaths::for_store(&store);

        tree_with(&paths.backup, "v2");
        tree_with(&paths.stage, "v3");
        assert!(!paths.state.exists(), "the marker never landed");

        let resumed = resume_page_format_migration(&store)
            .expect("an interrupted promotion is recoverable without its marker");
        assert!(resumed, "the recovery is reported as work done");
        assert!(store.is_dir(), "the profile boots again");
        assert_eq!(which(&store), "v3", "the staged v3 tree is promoted");
        assert!(is_promoted(&store), "and says so durably");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every store migrated before the sentinel existed carries `complete` and
    /// no sentinel, so requiring one there refuses to open the owner's data.
    ///
    /// This is not hypothetical: it panicked the app on boot against the QA
    /// profile fixture, which is exactly such a store, and the whole local gate
    /// was green at the time. `complete` is written only once the v3 tree is
    /// live, so the phase is already proof and needs no corroboration.
    #[test]
    fn a_store_completed_before_the_sentinel_still_opens() {
        let dir = scratch("legacy-complete");
        let store = dir.join("db");
        let paths = PageMigrationPaths::for_store(&store);

        tree_with(&store, "v3");
        assert!(
            !is_promoted(&store),
            "a pre-sentinel store has no such file"
        );
        write_migration_phase(&paths.state, "complete").expect("the marker is written");

        assert!(
            resume_page_format_migration(&store)
                .expect("a store completed before the sentinel must still open"),
            "the completed migration is reported as settled"
        );
        assert_eq!(which(&store), "v3", "the owner's data is untouched");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An ordinary store that predates this marker entirely must be left alone:
    /// no marker file, nothing in flight, nothing to recover.
    #[test]
    fn a_store_with_no_migration_in_flight_is_untouched() {
        let dir = scratch("no-migration");
        let store = dir.join("db");
        tree_with(&store, "v3");

        assert!(
            !resume_page_format_migration(&store).expect("a settled store resumes cleanly"),
            "there is no migration to resume"
        );
        assert_eq!(which(&store), "v3");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
