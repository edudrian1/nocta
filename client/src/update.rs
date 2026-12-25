use crate::{App, Store, ctx::Ctx};
use anyhow::{Context, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use slint::ComponentHandle;
use std::{cell::RefCell, path::PathBuf, time::Duration};

const LATEST: &str = "https://api.github.com/repos/edudrian1/nocta/releases/latest";
const DOWNLOADS: &str = "https://github.com/edudrian1/nocta/releases/download/";
const SETUP: &str = "NoctaSetup.exe";

#[derive(Debug, Clone, Deserialize)]
struct Release {
    tag_name: String,
    assets: Vec<Asset>,
}

#[derive(Debug, Clone, Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct Update {
    version: String,
    url: String,
    sha256: String,
}

thread_local! {
    static READY: RefCell<Option<Update>> = const { RefCell::new(None) };
}

fn parts(version: &str) -> Option<[u32; 3]> {
    let mut numbers = version.trim_start_matches('v').split('.').map(|n| n.parse().ok());
    let found = [numbers.next()??, numbers.next()??, numbers.next()??];
    numbers.next().is_none().then_some(found)
}

/// Only a newer version, from this repository, with a checksum to verify it.
fn newer(release: Release, current: &str) -> Option<Update> {
    if parts(&release.tag_name)? <= parts(current)? {
        return None;
    }
    let asset = release.assets.into_iter().find(|a| a.name == SETUP && a.browser_download_url.starts_with(DOWNLOADS))?;
    let sha256 = asset.digest?.strip_prefix("sha256:")?.to_lowercase();
    Some(Update { version: release.tag_name.trim_start_matches('v').to_owned(), url: asset.browser_download_url, sha256 })
}

fn client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder().user_agent("Nocta").connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(60)).build()
}

async fn check() -> anyhow::Result<Option<Update>> {
    let release: Release = client()?.get(LATEST).send().await?.error_for_status()?.json().await?;
    Ok(newer(release, env!("CARGO_PKG_VERSION")))
}

async fn download(update: &Update, progress: impl Fn(u32)) -> anyhow::Result<PathBuf> {
    let mut response = client()?.get(&update.url).send().await?.error_for_status()?;
    let total = response.content_length().unwrap_or(0).max(1);
    let mut bytes = Vec::new();
    let mut shown = 0;
    while let Some(chunk) = response.chunk().await? {
        bytes.extend_from_slice(&chunk);
        let percent = (bytes.len() as u64 * 100 / total).min(100) as u32;
        if percent != shown {
            shown = percent;
            progress(percent);
        }
    }
    let hash: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    ensure!(hash == update.sha256, "la descarga no coincide con la original");
    let path = std::env::temp_dir().join(format!("NoctaSetup-{}.exe", update.version));
    tokio::fs::write(&path, bytes).await.context("no se pudo guardar")?;
    Ok(path)
}

pub fn install(app: &App, ctx: &Ctx) {
    let watcher = ctx.clone();
    ctx.spawn(async move {
        loop {
            match check().await {
                Ok(Some(update)) => watcher.ui(move |app| {
                    app.global::<Store>().set_update_version(update.version.as_str().into());
                    READY.with(|r| *r.borrow_mut() = Some(update));
                }),
                Ok(None) => {}
                Err(e) => tracing::warn!("update check: {e:#}"),
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });

    let (ctx, weak) = (ctx.clone(), app.as_weak());
    app.global::<Store>().on_update(move || {
        let Some(app) = weak.upgrade() else { return };
        let store = app.global::<Store>();
        let Some(update) = READY.with(|r| r.borrow().clone()).filter(|_| store.get_update_progress() < 0) else { return };
        store.set_update_progress(0);
        let ctx = ctx.clone();
        ctx.clone().spawn(async move {
            let ui = ctx.clone();
            let result = download(&update, move |p| ui.ui(move |app| app.global::<Store>().set_update_progress(p as i32))).await;
            let started = result.and_then(|path| {
                std::process::Command::new(path).args(["/SILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]).spawn().context("no se pudo abrir el instalador")
            });
            ctx.ui(move |app| match started {
                Ok(_) => {
                    let _ = slint::quit_event_loop();
                }
                Err(e) => {
                    tracing::warn!("update: {e:#}");
                    app.global::<Store>().set_update_progress(-1);
                    crate::menu::toast(app, "No se pudo actualizar. Inténtalo otra vez en un rato");
                }
            });
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, url: &str, digest: Option<&str>) -> Release {
        Release { tag_name: tag.into(), assets: vec![Asset { name: SETUP.into(), browser_download_url: url.into(), digest: digest.map(Into::into) }] }
    }

    #[test]
    fn offers_only_newer_verified_releases_from_this_repo() {
        let good = format!("{DOWNLOADS}v0.10.0/{SETUP}");
        let sum = Some("sha256:AB12");
        assert_eq!(newer(release("v0.10.0", &good, sum), "0.9.0").map(|u| (u.version, u.sha256)), Some(("0.10.0".into(), "ab12".into())));
        assert_eq!(newer(release("v0.9.0", &good, sum), "0.9.0"), None);
        assert_eq!(newer(release("v0.8.9", &good, sum), "0.9.0"), None);
        assert_eq!(newer(release("v0.10.0", &good, None), "0.9.0"), None);
        assert_eq!(newer(release("v0.10.0", "https://github.com/otro/nocta/releases/download/x", sum), "0.9.0"), None);
        assert_eq!(newer(release("beta", &good, sum), "0.9.0"), None);
    }
}
