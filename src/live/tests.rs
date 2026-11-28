use super::*;
use crate::testing::{fake_ado, ok, rest_pr};
use std::{net::TcpListener, sync::mpsc, thread, time::Duration};
use tungstenite::Message;

const LIMIT: Duration = Duration::from_secs(8);

#[test]
fn replies_before_queued_changes_and_stops_after_a_disconnect() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/acme", listener.local_addr().unwrap());
    let (release, commands) = mpsc::channel::<()>();
    let socket = thread::spawn(move || {
        let (conn, _) = listener.accept().unwrap();
        conn.set_read_timeout(Some(LIMIT)).unwrap();
        let mut ws = tungstenite::accept(conn).unwrap();
        let text = |v: Value| Message::text(v.to_string());
        let callback = |m| json!({"M":[{"H":"pullrequestdetailhub","M":m,"A":[]}]});
        ws.send(text(json!({"S":1}))).unwrap();
        let sub: Value = serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(sub["A"], json!([9, "repo"]));
        ws.send(text(callback("onDiscussionsUpdated"))).unwrap();
        ws.send(text(json!({"I":"0"}))).unwrap();
        commands.recv_timeout(LIMIT).unwrap();
        // A keepalive must not reach the client as an empty change.
        ws.send(text(json!({}))).unwrap();
        ws.send(text(json!({"M":[{"H":"PullRequestDetailHub","M":"OnLabelsUpdated","A":[]}]}))).unwrap();
        commands.recv_timeout(LIMIT).unwrap();
        ws.send(text(json!({"D":1}))).unwrap();
    });
    let (messages, client) = mpsc::channel();
    let replies = messages.clone();
    let session = Session::new(Arc::new(move |m| messages.send(m).unwrap())).unwrap();
    session.open_target(pr_target(base), |reply| replies.send(reply).unwrap()).unwrap();
    let next = || client.recv_timeout(LIMIT).unwrap();
    let opened = next();
    assert_eq!(opened["snapshot"]["details"]["title"], "snapshot");
    let params = json!({"subscription":opened["subscription"]});
    assert_eq!(next()["params"]["changes"], json!({"discussion":[]}));
    release.send(()).unwrap();
    assert_eq!(next()["params"]["changes"], json!({"labels":[{"name":"updated"}]}));
    release.send(()).unwrap();
    assert_eq!(next()["method"], "pr.disconnected");
    session.close(params.as_object().unwrap()).unwrap();
    socket.join().unwrap();
    assert!(client.try_recv().is_err());
}

#[test]
fn a_close_sent_the_moment_open_replies_finds_its_subscription() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/acme", listener.local_addr().unwrap());
    let socket = thread::spawn(move || {
        let (conn, _) = listener.accept().unwrap();
        conn.set_read_timeout(Some(LIMIT)).unwrap();
        let mut ws = tungstenite::accept(conn).unwrap();
        ws.send(Message::text(json!({"S":1}).to_string())).unwrap();
        ws.read().unwrap();
        ws.send(Message::text(json!({"I":"0"}).to_string())).unwrap();
        // Closing the subscription drops the socket.
        while ws.read().is_ok() {}
    });
    let session = Session::new(Arc::new(|_| {})).unwrap();
    let session = &session;
    let (closed, close_result) = mpsc::channel();
    // `dova rpc` runs each request on its own thread, so a close can race the rest of its open.
    thread::scope(|threads| {
        session
            .open_target(pr_target(base), |reply| {
                let params = json!({"subscription":reply["subscription"]});
                threads.spawn(move || closed.send(session.close(params.as_object().unwrap()).is_ok()).unwrap());
                thread::sleep(Duration::from_millis(200));
            })
            .unwrap();
    });
    assert!(close_result.recv_timeout(LIMIT).unwrap(), "close did not find the subscription open just replied with");
    socket.join().unwrap();
}

#[test]
fn a_hub_that_goes_silent_is_replaced_and_the_pr_reread() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/acme", listener.local_addr().unwrap());
    let socket = thread::spawn(move || {
        let accept = || {
            let (conn, _) = listener.accept().unwrap();
            conn.set_read_timeout(Some(LIMIT)).unwrap();
            let mut ws = tungstenite::accept(conn).unwrap();
            ws.send(Message::text(json!({"S":1}).to_string())).unwrap();
            ws.read().unwrap();
            ws.send(Message::text(json!({"I":"0"}).to_string())).unwrap();
            ws
        };
        // The first connection never sends another frame, not even a keepalive.
        let mut silent = accept();
        let mut fresh = accept();
        assert!(silent.read().is_err(), "the dead connection was not dropped");
        let labels = json!({"M":[{"H":"PullRequestDetailHub","M":"OnLabelsUpdated","A":[]}]});
        fresh.send(Message::text(labels.to_string())).unwrap();
        while fresh.read().is_ok() {}
    });
    let (messages, client) = mpsc::channel();
    let session = Session::new(Arc::new(move |m| messages.send(m).unwrap())).unwrap();
    let (opened, reply) = mpsc::channel();
    let target = target(base, json!({"ConnectionToken":"test","KeepAliveTimeout":1}), &[Duration::ZERO]);
    session.open_target(target, |r| opened.send(r).unwrap()).unwrap();
    let params = json!({"subscription":reply.recv_timeout(LIMIT).unwrap()["subscription"]});
    let next = || client.recv_timeout(LIMIT).unwrap();
    let reread = next();
    assert_eq!(reread["method"], "pr.changed");
    assert_eq!(reread["params"]["changes"]["details"]["title"], "snapshot");
    assert_eq!(next()["params"]["changes"], json!({"labels":[{"name":"updated"}]}));
    session.close(params.as_object().unwrap()).unwrap();
    socket.join().unwrap();
}

#[test]
fn asked_for_pictures_a_view_puts_each_in_place_and_fetches_it_once() {
    let shot = "https://dev.azure.com/acme/project/_apis/git/repositories/repo/pullRequests/9/attachments/shot.png";
    let description = format!("![shot]({shot})");
    let ado = Arc::new(fake_ado(Box::new(move |r| {
        if r.path.ends_with("/attachments/shot.png") {
            return Some(crate::testing::bytes_response(b"\x89PNG\r\n\x1a\nthe picture"));
        }
        if r.path.ends_with("/workitems") {
            return ok(json!({"value":[]}));
        }
        let data = json!({"pullRequest":rest_pr(9,json!({"title":"snapshot","description":description,"reviewers":[]})),
            "discussionThreads":[],"latestIterationId":2,"iterations":[{"id":2,"commonRefCommit":{"commitId":"base"},"sourceRefCommit":{"commitId":"head"}}],
            "latestChanges":{"changeEntries":[]},"labels":[],"policies":[],"statuses":[]});
        ok(json!({"dataProviders":{"ms.vss-code-web.pr-detail-data-provider":data}}))
    })));
    let mut pr =
        crate::ado::map::to_pull_request(&rest_pr(9, json!({})), "https://dev.azure.com/acme", "project", "repo");
    pr.repo_id = Some("repo".into());
    let target = Target {
        transport: ado.clone(),
        org_url: "https://dev.azure.com/acme".into(),
        org: "acme".into(),
        item: Item::Pr(Box::new(pr)),
        hub_url: String::new(),
        host: "host".into(),
        reconnect: &[],
        pictures: Some(Mutex::default()),
    };
    let picture = "![shot](data:image/png;base64,iVBORw0KGgp0aGUgcGljdHVyZQ==)";
    let sections = Resource::Pr.sections();
    assert_eq!(target.read(&sections).unwrap()["details"]["description"], picture);
    // Read again, as for a change, it is put in place without being fetched again.
    assert_eq!(target.read(&sections).unwrap()["details"]["description"], picture);
    let fetched = ado.requests().into_iter().filter(|r| r.path.contains("/attachments/")).count();
    assert_eq!(fetched, 1);

    // Unasked, the link stays.
    let plain = Target { pictures: None, ..target };
    assert_eq!(plain.read(&sections).unwrap()["details"]["description"], format!("![shot]({shot})"));
}

fn pr_target(hub_url: String) -> Arc<Target> {
    target(hub_url, json!({"ConnectionToken":"test"}), &[])
}

fn target(hub_url: String, negotiate: Value, reconnect: &'static [Duration]) -> Arc<Target> {
    let ado = Arc::new(fake_ado(Box::new(move |r| {
        if r.path.ends_with("/negotiate") {
            return ok(negotiate.clone());
        }
        if r.path.ends_with("/start") {
            return ok(json!({"Response":"started"}));
        }
        if r.path.ends_with("/workitems") {
            return ok(json!({"value":[]}));
        }
        let mask = &r.body["dataProviderContext"]["properties"]["types"];
        let data = match mask.as_u64().unwrap() {
            1019 => json!({"pullRequest":rest_pr(9,json!({"title":"snapshot","reviewers":[]})),
                "discussionThreads":[],"latestIterationId":2,"iterations":[{"id":2,"commonRefCommit":{"commitId":"base"},"sourceRefCommit":{"commitId":"head"}}],
                "latestChanges":{"changeEntries":[]},"labels":[],"policies":[],"statuses":[]}),
            792 => json!({"discussionThreads":[]}),
            32 => json!({"labels":[{"name":"updated"}]}),
            mask => panic!("unexpected mask {mask}"),
        };
        ok(json!({"dataProviders":{"ms.vss-code-web.pr-detail-data-provider":data}}))
    })));
    let pr = crate::ado::map::to_pull_request(&rest_pr(9, json!({})), "https://dev.azure.com/acme", "project", "repo");
    let mut pr = pr;
    pr.repo_id = Some("repo".into());
    Arc::new(Target {
        transport: ado,
        org_url: "https://dev.azure.com/acme".into(),
        org: "acme".into(),
        item: Item::Pr(Box::new(pr)),
        hub_url,
        host: "host".into(),
        reconnect,
        pictures: None,
    })
}
