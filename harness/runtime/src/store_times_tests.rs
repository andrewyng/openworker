use super::*;

/// A session record as the engine saves it.
fn session_row(db: &Connection, id: &str, agent: &str) {
    let session: Session = serde_json::from_value(json!({"id":id,"name":"test","workspace":"/work","coworker":agent,"bundle_digest":"b","schema_digest":null,"interactions":[],"turn":null,"sandbox":null,"closed":false,"resource_policy":crate::resource_policy::Resolved::default()})).unwrap();
    db.execute(
        "INSERT INTO sessions VALUES(?,?)",
        params![id, serde_json::to_string(&session).unwrap()],
    )
    .unwrap();
}

/// The schema-9 tables a journal written before entry times had, with one session's turn.
fn old_store(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    let db = Connection::open(root.join("runtime.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE history(session_id TEXT NOT NULL,seq INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(session_id,seq));
        CREATE TABLE attempts(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,status TEXT NOT NULL,text TEXT NOT NULL,truncated INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE submissions(session_id TEXT, submission_id TEXT, text TEXT, turn_id TEXT, PRIMARY KEY(session_id,submission_id));
        CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL, turn_id TEXT,kind TEXT NOT NULL,data TEXT NOT NULL);
        CREATE INDEX session_events ON events(session_id,id);",
    )
    .unwrap();
    session_row(&db, "s_old", "guide");
    db.execute_batch(
        "        INSERT INTO events(session_id,turn_id,kind,data) VALUES('s_old','t_old','turn_accepted','{}');
        INSERT INTO events(session_id,turn_id,kind,data) VALUES('s_old','t_old','turn_completed','{\"status\":\"completed\"}');
        PRAGMA user_version=9;",
    )
    .unwrap();
}

#[test]
fn an_old_journal_gains_entry_times_and_keeps_its_entries() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("state");
    old_store(&root);
    let before = now_ms() as i64;
    let store = Store::open(&root).unwrap();
    let version: i64 = store
        .db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 11);
    // The old turn is still listed, without times: they were never kept.
    let runs = store
        .list_runs(&RunQuery {
            limit: 10,
            ..RunQuery::default()
        })
        .unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(
        (
            runs[0].turn_id.as_str(),
            runs[0].agent.as_deref(),
            runs[0].status.as_deref(),
            runs[0].started_ms
        ),
        ("t_old", Some("guide"), Some("completed"), None)
    );
    // A new entry, written by any writer, is given the time it was saved.
    store
        .db
        .execute_batch(
            "INSERT INTO events(session_id,turn_id,kind,data) VALUES('s_old','t_new','turn_accepted','{}');",
        )
        .unwrap();
    let after = now_ms() as i64;
    let runs = store
        .list_runs(&RunQuery {
            limit: 10,
            ..RunQuery::default()
        })
        .unwrap();
    assert_eq!(runs[0].turn_id, "t_new");
    let at = runs[0].started_ms.unwrap();
    assert!(
        at >= before - 1000 && at <= after + 1000,
        "{at} not in {before}..{after}"
    );
    assert_eq!(runs[0].status, None);
    // A time window leaves out the turn with no time.
    let since = store
        .list_runs(&RunQuery {
            since_ms: Some(before - 1000),
            limit: 10,
            ..RunQuery::default()
        })
        .unwrap();
    assert_eq!(
        since.iter().map(|r| r.turn_id.as_str()).collect::<Vec<_>>(),
        ["t_new"]
    );
    drop(store);
    // Opened again: nothing is added twice.
    let store = Store::open(&root).unwrap();
    let entries = store
        .turn_entries("s_old", "t_old", (1, None), &["turn_completed"])
        .unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].created_ms, None);
}

#[test]
fn runs_are_listed_newest_first_with_filters_and_pages() {
    let store = Store::memory().unwrap();
    session_row(&store.db, "s1", "guide");
    session_row(&store.db, "s2", "writer");
    store
        .db
        .execute_batch(
            "INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('s1','a','turn_accepted','{}',1000);
            INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('s1','a','turn_completed','{\"status\":\"completed\"}',1500);
            INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('s2','b','turn_accepted','{}',2000);
            INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('s2','b','turn_completed','{\"status\":\"failed\"}',2600);
            INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('s1','c','turn_accepted','{}',3000);",
        )
        .unwrap();
    let list = |q: RunQuery| -> Vec<String> {
        store
            .list_runs(&RunQuery { limit: 10, ..q })
            .unwrap()
            .into_iter()
            .map(|r| r.turn_id)
            .collect()
    };
    assert_eq!(list(RunQuery::default()), ["c", "b", "a"]);
    assert_eq!(
        list(RunQuery {
            agent: Some("guide".into()),
            ..RunQuery::default()
        }),
        ["c", "a"]
    );
    assert_eq!(
        list(RunQuery {
            status: Some("failed".into()),
            ..RunQuery::default()
        }),
        ["b"]
    );
    assert_eq!(
        list(RunQuery {
            status: Some("running".into()),
            ..RunQuery::default()
        }),
        ["c"]
    );
    assert_eq!(
        list(RunQuery {
            since_ms: Some(1500),
            until_ms: Some(3000),
            ..RunQuery::default()
        }),
        ["b"]
    );
    assert_eq!(
        list(RunQuery {
            session_id: Some("s2".into()),
            ..RunQuery::default()
        }),
        ["b"]
    );
    let first = store
        .list_runs(&RunQuery {
            limit: 2,
            ..RunQuery::default()
        })
        .unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(
        list(RunQuery {
            before: Some(first[1].cursor),
            ..RunQuery::default()
        }),
        ["a"]
    );
    let b = &store
        .list_runs(&RunQuery {
            status: Some("failed".into()),
            limit: 1,
            ..RunQuery::default()
        })
        .unwrap()[0];
    assert_eq!(
        (b.started_ms, b.ended_ms, b.agent.as_deref()),
        (Some(2000), Some(2600), Some("writer"))
    );
}

#[test]
fn a_new_journal_stamps_entries_by_itself() {
    let store = Store::memory().unwrap();
    session_row(&store.db, "s", "guide");
    store
        .db
        .execute_batch("INSERT INTO events(session_id,turn_id,kind,data) VALUES('s','t','turn_accepted','{}');")
        .unwrap();
    let row = &store
        .list_runs(&RunQuery {
            limit: 1,
            ..RunQuery::default()
        })
        .unwrap()[0];
    let now = now_ms() as i64;
    let at = row.started_ms.unwrap();
    assert!((now - 5_000..=now + 1_000).contains(&at), "{at} vs {now}");
}

#[test]
fn a_session_is_deleted_whole_and_busy_ones_are_kept() {
    let mut store = Store::memory().unwrap();
    session_row(&store.db, "old", "guide");
    session_row(&store.db, "new", "guide");
    store
        .db
        .execute_batch(
            "INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('old','t','turn_accepted','{}',1000);
            INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('old','t','turn_completed','{\"status\":\"completed\"}',2000);
            INSERT INTO history VALUES('old',0,'{\"role\":\"user\",\"content\":\"PRIVATE\"}');
            INSERT INTO submissions VALUES('old','k','PRIVATE','t');
            INSERT INTO attempts VALUES('a','old','t','done','PRIVATE',0);
            INSERT INTO events(session_id,turn_id,kind,data,created_ms) VALUES('new','u','turn_accepted','{}',9000);",
        )
        .unwrap();
    // Only the session idle since before the cutoff is found.
    assert_eq!(store.sessions_idle_before(5000, 10).unwrap(), ["old"]);
    let gone = store.delete_session("old").unwrap();
    assert_eq!((gone.deleted, gone.entries), (true, 2));
    for table in ["events", "history", "submissions", "attempts"] {
        let left: i64 = store
            .db
            .query_row(
                &format!("SELECT count(*) FROM {table} WHERE session_id='old'"),
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "{table}");
    }
    assert!(store.metadata("old").is_err());
    assert!(store.delete_session("old").is_err());
    // The other session is untouched.
    assert_eq!(
        store
            .turn_entries("new", "u", (1, None), &["turn_accepted"])
            .unwrap()
            .len(),
        1
    );
    // A session with a turn that has not ended is kept, and says why.
    store.accept("new", "k2", "Hello").unwrap();
    assert!(!terminal(
        &store.metadata("new").unwrap().turn.unwrap().status
    ));
    let kept = store.delete_session("new").unwrap();
    assert!(!kept.deleted);
    assert!(kept.refused.unwrap().contains("not ended"));
    assert!(store.metadata("new").is_ok());
}
