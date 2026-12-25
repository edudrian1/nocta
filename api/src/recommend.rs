use crate::models::{Card, Section, s};
use crate::web::WebApi;
use futures::stream::{self, StreamExt};
use librespot::core::{SpotifyUri, session::Session};
use librespot::metadata::{Metadata, Playlist, Track};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// The mix Spotify makes from a song or an artist with what people play next to it.
async fn station(session: &Session, seed: &str) -> Option<(Option<String>, Vec<String>)> {
    let uri = SpotifyUri::from_uri(seed).ok()?;
    let bytes = session.spclient().get_radio_for_track(&uri).await.inspect_err(|e| tracing::warn!("radio {seed}: {e}")).ok()?;
    let found: Value = serde_json::from_slice(&bytes).ok()?;
    let uris: Vec<String> = found.get("mediaItems")?.as_array()?.iter().map(|i| s(i, "uri")).filter(|u| !u.is_empty()).collect();
    let Some(list) = uris.iter().find(|u| u.starts_with("spotify:playlist:")) else { return Some((None, uris)) };
    Some((Some(list.clone()), playlist_tracks(session, list).await))
}

async fn playlist_tracks(session: &Session, uri: &str) -> Vec<String> {
    let Ok(parsed) = SpotifyUri::from_uri(uri) else { return Vec::new() };
    match Playlist::get(session, &parsed).await {
        Ok(list) => list.contents.items.iter().filter_map(|i| i.id.to_uri().ok()).collect(),
        Err(e) => {
            tracing::warn!("station {uri}: {e}");
            Vec::new()
        }
    }
}

pub async fn radio(session: &Session, track: &str) -> Vec<String> {
    let tracks = station(session, track).await.map(|(_, t)| t).unwrap_or_default();
    tracks.into_iter().filter(|u| u != track).take(50).collect()
}

/// Songs that turn up next to many of the seeds come first; within that, the ones closer to the top.
fn rank(stations: &[Vec<String>], known: &HashSet<String>) -> Vec<String> {
    let mut score: HashMap<&str, f64> = HashMap::new();
    for list in stations {
        let mut seen = HashSet::new();
        for (place, uri) in list.iter().enumerate() {
            if uri.starts_with("spotify:track:") && !known.contains(uri) && seen.insert(uri) {
                *score.entry(uri).or_default() += 1.0 + 1.0 / (place + 2) as f64;
            }
        }
    }
    let mut out: Vec<(&str, f64)> = score.into_iter().collect();
    out.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(b.0)));
    out.into_iter().map(|(uri, _)| uri.to_owned()).collect()
}

/// Up to `count` items taken evenly from the whole list.
fn spread(list: &[String], count: usize) -> Vec<String> {
    if list.len() <= count {
        return list.to_vec();
    }
    (0..count).map(|i| list[i * list.len() / count].clone()).collect()
}

async fn stations(session: &Session, seeds: Vec<String>) -> Vec<(Option<String>, Vec<String>)> {
    stream::iter(seeds).map(|seed| async move { station(session, &seed).await }).buffered(4).filter_map(|s| async move { s }).collect().await
}

/// What people play next to the songs of a playlist, without the ones it already has.
pub async fn like(session: &Session, tracks: &[String]) -> Vec<String> {
    let songs: Vec<String> = tracks.iter().filter(|u| u.starts_with("spotify:track:")).cloned().collect();
    let found = stations(session, spread(&songs, 16)).await;
    let lists: Vec<Vec<String>> = found.into_iter().map(|(_, t)| t).collect();
    rank(&lists, &songs.into_iter().collect())
}

pub async fn fill(api: &WebApi, session: &Session, playlist: &str, uris: &[String]) -> anyhow::Result<()> {
    for part in uris.chunks(100) {
        if let Err(web) = api.post(&format!("/playlists/{playlist}/items"), Some(json!({ "uris": part }))).await {
            crate::native::playlist_add(session, playlist, part).await.inspect_err(|e| tracing::warn!("fill playlist via web: {web:#}; native: {e:#}"))?;
        }
    }
    Ok(())
}

pub async fn sections(api: &WebApi, session: &Session) -> Vec<Section> {
    let top: Value = match api.get("/me/top/tracks?limit=20&time_range=short_term").await {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("top tracks: {e}");
            return Vec::new();
        }
    };
    let artists: Value = api.get("/me/top/artists?limit=20&time_range=short_term").await.unwrap_or_default();
    let list = |v: &Value| v.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let mine: Vec<String> = list(&top).iter().map(|t| s(t, "uri")).collect();
    let mine_artists: Vec<String> = list(&artists).iter().map(|a| s(a, "uri")).collect();

    let mut seeds = spread(&mine, 8);
    seeds.extend(mine_artists.iter().take(4).cloned());
    let found = stations(session, seeds).await;
    let lists: Vec<Vec<String>> = found.iter().map(|(_, t)| t.clone()).collect();
    let songs = rank(&lists, &mine.iter().cloned().collect());

    let tracks: Vec<(Card, Vec<String>)> = stream::iter(songs.into_iter().take(48))
        .map(|uri| async move {
            let track = Track::get(session, &SpotifyUri::from_uri(&uri).ok()?).await.ok()?;
            let covers = if track.album.covers.is_empty() { &track.album.cover_group } else { &track.album.covers };
            let card = Card {
                id: uri.rsplit(':').next()?.to_owned(),
                uri,
                kind: "track".into(),
                title: track.name.clone(),
                subtitle: track.artists.iter().map(|a| a.name.clone()).collect::<Vec<_>>().join(", "),
                image: crate::collection::cover_url(covers, 300),
                pinned: false,
            };
            Some((card, track.artists.iter().filter_map(|a| a.id.to_uri().ok()).collect()))
        })
        .buffered(8)
        .filter_map(|t| async move { t })
        .collect()
        .await;

    let mut seen: HashSet<String> = mine_artists.into_iter().collect();
    let new_artists: Vec<String> = tracks.iter().flat_map(|(_, a)| a.iter().cloned()).filter(|a| seen.insert(a.clone())).take(14).collect();
    let mut seen = HashSet::new();
    let playlists: Vec<String> = found.into_iter().filter_map(|(list, _)| list).filter(|p| seen.insert(p.clone())).collect();
    let cards = |uris: Vec<String>| async move {
        stream::iter(uris).map(|uri| async move { crate::home::decorate_native(session, &uri).await }).buffered(6).filter_map(|c| async move { c }).collect::<Vec<Card>>().await
    };
    let (artists, playlists) = tokio::join!(cards(new_artists), cards(playlists));

    // Not the same artist over and over.
    let mut per_artist: HashMap<String, usize> = HashMap::new();
    let songs = tracks
        .into_iter()
        .filter(|(_, a)| {
            let n = per_artist.entry(a.first().cloned().unwrap_or_default()).or_default();
            *n += 1;
            *n <= 2
        })
        .map(|(card, _)| card)
        .take(20)
        .collect();
    [("Canciones recomendadas", songs), ("Artistas recomendados", artists), ("Playlists recomendadas", playlists)]
        .into_iter()
        .filter(|(_, items): &(&str, Vec<Card>)| !items.is_empty())
        .map(|(title, items)| Section { eyebrow: None, title: title.into(), items, kind: "music".into() })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|i| format!("spotify:track:{i}")).collect()
    }

    #[test]
    fn songs_shared_by_more_seeds_come_first() {
        let known: HashSet<String> = list(&["mine"]).into_iter().collect();
        let mut odd = list(&["b", "shared"]);
        odd.push("spotify:episode:x".into());
        assert_eq!(rank(&[list(&["mine", "a", "shared"]), odd], &known), list(&["shared", "b", "a"]));
    }

    #[test]
    fn seeds_cover_the_whole_playlist() {
        let all = list(&["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
        assert_eq!(spread(&all, 5), list(&["0", "2", "4", "6", "8"]));
        assert_eq!(spread(&all[..2], 5), list(&["0", "1"]));
        assert!(spread(&[], 5).is_empty());
    }
}
