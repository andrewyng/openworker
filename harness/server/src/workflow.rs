//! Notices are scoped to one active submission. A client retry uses the
//! service receipt. Runtime delivery uses the same notice ID after races.
use super::*;
use openworker_sdk::agents::{Harness, Session};

pub async fn deliver(
    s: &Shared,
    h: &Harness,
    session: &Session,
    work: &engine::Work,
) -> Result<()> {
    if !work.definition.registration.workflow {
        return Ok(());
    }
    let rid = work.rid.clone();
    let notices = s
        .db(move |c| {
            let mut stmt = c.prepare(
                "SELECT notice,body FROM notices WHERE run=? AND body IS NOT NULL ORDER BY rowid",
            )?;
            let rows = stmt.query_map([rid], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    for (notice, body) in notices {
        let result=h.client().request("session/steer",json!({"session_id":session.id(),"submission_id":work.rid,"notice_id":notice,"text":body})).await?;
        let sid = work.sid.clone();
        let rid = work.rid.clone();
        s.write(move |tx| {
            tx.execute(
                "UPDATE notices SET body=NULL WHERE run=? AND notice=?",
                params![rid, notice],
            )?;
            store::event(
                tx,
                &sid,
                Some(&rid),
                "steering_result",
                json!({"noticeId":notice,"accepted":result["accepted"]}),
            )
        })
        .await?;
    }
    Ok(())
}
