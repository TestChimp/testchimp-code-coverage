mod cart;

use axum::{
    extract::State,
    http::{header, StatusCode},
    response::{Html, IntoResponse},
    routing::{get, post},
    Json, Router,
};
use cart::Cart;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct AddItem {
    item: String,
}

#[derive(Serialize)]
struct CartCount {
    count: usize,
}

#[derive(Serialize)]
struct Refund {
    status: &'static str,
}

async fn add_to_cart(State(cart): State<Cart>, Json(body): Json<AddItem>) -> Json<CartCount> {
    let count = cart.add(body.item);
    Json(CartCount { count })
}

// Nothing in the tests calls this, so its evidence should show zero covered lines.
async fn refund() -> Json<Refund> {
    Json(Refund { status: "refunded" })
}

async fn index() -> Html<&'static str> {
    Html(r#"<!doctype html><div id="root"></div><script src="/app.js"></script>"#)
}

async fn asset(name: &'static str, content_type: &'static str) -> impl IntoResponse {
    match tokio::fs::read(format!("web/dist/{name}")).await {
        Ok(bytes) => (StatusCode::OK, [(header::CONTENT_TYPE, content_type)], bytes),
        Err(_) => (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain")], Vec::new()),
    }
}

async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}

#[tokio::main]
async fn main() {
    // Starts the TestChimp cover helper when TESTCHIMP_COVER_ADDR is set; does nothing otherwise.
    if let Err(e) = testchimp_cover::serve_from_env() {
        eprintln!("{e} (cover helper not started)");
    }

    let app = Router::new()
        .route("/api/cart", post(add_to_cart))
        .route("/api/refund", post(refund))
        .route("/app.js", get(|| asset("app.js", "text/javascript")))
        .route("/app.js.map", get(|| asset("app.js.map", "application/json")))
        .route("/", get(index))
        .with_state(Cart::default());

    let addr = format!("127.0.0.1:{}", std::env::var("PORT").unwrap_or_else(|_| "4312".into()));
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    println!("listening on {addr}");
    // A graceful shutdown lets a deferred-mode run write its profile when the server is stopped with SIGTERM.
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("serve");
}
