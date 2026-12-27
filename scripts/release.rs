use std::collections::HashSet;
use std::io::{self, Read};

const TEMPLATE: &str = include_str!("release.html");

fn ids(html: &str) -> Result<HashSet<&str>, &'static str> {
    let mut ids = HashSet::new();
    for part in html.split(" id=\"").skip(1) {
        let (id, _) = part.split_once('"').ok_or("invalid ID")?;
        if !ids.insert(id) { return Err("duplicate ID"); }
    }
    Ok(ids)
}

fn generate(source: &str, version: &str) -> Result<String, &'static str> {
    if version.is_empty() || !version.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
        return Err("invalid version");
    }
    let (head, body) = source.split_once("<body class=\"login-only\">").ok_or("body")?;
    let (gate, rest) = body.split_once("<header class=\"app-header\"").ok_or("header")?;
    let (header, main) = rest.split_once("<main class=\"app-main\" id=\"appMain\" hidden>").ok_or("main")?;
    let (views, tail) = main.split_once("</main>").ok_or("main end")?;
    let (nav, scripts) = tail.split_once("<script src=\"session-security.js\"").ok_or("scripts")?;
    let (home, rest) = views.split_once("<section class=\"view\" id=\"englishView\">").ok_or("English")?;
    let (english, rest) = rest.split_once("<section class=\"view\" id=\"fitnessView\" lang=\"zh-Hant\">").ok_or("Fitness")?;
    let (fitness, settings) = rest.split_once("<section class=\"view\" id=\"settingsView\">").ok_or("Settings")?;
    if !gate.contains("type=\"password\"") || !gate.contains("type=\"email\"")
        || !head.contains("Content-Security-Policy") || !home.contains("id=\"homeView\"")
        || !nav.contains("id=\"bottomNav\"") || !scripts.contains("src=\"dashboard.js\"") {
        return Err("incomplete source");
    }
    let (_, home) = home.split_once("</div>").ok_or("Home identity")?;
    let (_, action) = fitness.split_once("</p>").ok_or("Fitness identity")?;
    let (action, fitness) = action.split_once("</div>").ok_or("Fitness action")?;
    if !action.contains("href=\"#fitnessReportForm\"") { return Err("Fitness action"); }
    let mut html = TEMPLATE.to_owned();
    for (slot, content) in [
        ("head", head), ("gate", gate), ("header", header), ("home", home),
        ("english", english), ("fitness", fitness), ("settings", settings),
        ("fitnessAction", action), ("nav", nav), ("scripts", scripts),
    ] {
        html = html.replace(&format!("{{{{{slot}}}}}"), content.trim_end());
    }
    for extension in [".css", ".js"] {
        html = html.replace(&format!("{extension}\""), &format!("{extension}?build={version}\""));
    }
    if html.contains("{{") || ids(&html)? != ids(source)? { return Err("DOM mismatch"); }
    Ok(html)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let version = std::env::args().nth(1).ok_or("version required")?;
    let mut source = String::new();
    io::stdin().read_to_string(&mut source)?;
    print!("{}", generate(&source, &version)?);
    Ok(())
}
