//! The local server on its own, for tests: ms-local <server url> <data dir> [first port]
#[tokio::main]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 3 { eprintln!("ms-local <server url> <data dir> [first port]"); std::process::exit(2); }
    let p: u16 = a.get(3).and_then(|p| p.parse().ok()).unwrap_or(17630);
    let cfg = ms_local::Config { data_dir: a[2].clone().into(), server: a[1].trim_end_matches('/').into(), ports: [p, p + 1, p + 2] };
    match ms_local::start(cfg).await {
        Ok(app) => { println!("{}", app.enter_url("")); std::future::pending::<()>().await }
        Err(e) => { eprintln!("{e}"); std::process::exit(1) }
    }
}
