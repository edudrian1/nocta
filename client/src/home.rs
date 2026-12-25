use crate::{App, CardData, SectionData, Store, ctx::Ctx, state};
use serde::{Deserialize, Serialize};
use slint::{ComponentHandle, ModelRc, VecModel};
use std::{cell::RefCell, collections::BTreeMap};

/// How the user arranged Home. Sections go by title, the only name Spotify gives them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Layout {
    /// None follows Spotify's own picks.
    pub quick: Option<Vec<String>>,
    pub order: Vec<String>,
    pub hidden: Vec<String>,
    pub size: String,
    /// The big "new release" banner on top.
    pub banner: bool,
    /// By section: what always goes first, and what never shows again.
    pub pinned: BTreeMap<String, Vec<String>>,
    pub removed: BTreeMap<String, Vec<String>>,
    pub shortcuts: bool,
}

impl Default for Layout {
    fn default() -> Self {
        Self { quick: None, order: Vec::new(), hidden: Vec::new(), size: "m".into(), banner: false, pinned: BTreeMap::new(), removed: BTreeMap::new(), shortcuts: true }
    }
}

thread_local! {
    static LAYOUT: RefCell<Layout> = RefCell::new(Layout::default());
}

pub fn layout() -> Layout {
    LAYOUT.with(|l| l.borrow().clone())
}

pub fn load(app: &App, saved: Layout) {
    LAYOUT.with(|l| *l.borrow_mut() = saved);
    show_options(app);
}

fn swap(list: &mut [String], id: &str, forward: bool) {
    let Some(at) = list.iter().position(|x| x == id) else { return };
    let to = if forward { at + 1 } else { at.wrapping_sub(1) };
    if to < list.len() {
        list.swap(at, to);
    }
}

fn toggle(list: &mut Vec<String>, id: &str) {
    match list.iter().position(|x| x == id) {
        Some(at) => drop(list.remove(at)),
        None => list.push(id.to_owned()),
    }
}

impl Layout {
    /// `quick` and `titles` are what Home shows now, for the first change over Spotify's own arrangement.
    fn change(&mut self, action: &str, id: &str, quick: Vec<String>, titles: Vec<String>) {
        match action {
            "left" | "right" | "remove" | "add" => {
                let mut list = quick;
                match action {
                    "remove" => list.retain(|u| u != id),
                    "add" if !list.iter().any(|u| u == id) => list.push(id.to_owned()),
                    "add" => {}
                    _ => swap(&mut list, id, action == "right"),
                }
                self.quick = Some(list);
            }
            "up" | "down" => {
                let mut list = titles;
                swap(&mut list, id, action == "down");
                // Sections that aren't here today keep their place in the list.
                list.extend(self.order.iter().filter(|t| !list.contains(t)).cloned().collect::<Vec<_>>());
                self.order = list;
            }
            // Here `id` is the section and the card, and `quick` the cards it shows.
            "card-left" | "card-right" | "card-remove" | "card-add" => {
                let Some((title, uri)) = id.split_once('\n') else { return };
                let pinned = self.pinned.entry(title.to_owned()).or_default();
                let removed = self.removed.entry(title.to_owned()).or_default();
                match action {
                    "card-remove" => {
                        pinned.retain(|u| u != uri);
                        removed.push(uri.to_owned());
                    }
                    "card-add" => {
                        removed.retain(|u| u != uri);
                        if !pinned.iter().any(|u| u == uri) {
                            pinned.insert(0, uri.to_owned());
                        }
                    }
                    _ => {
                        let mut list = quick;
                        swap(&mut list, uri, action == "card-right");
                        // Everything up to the moved card stays put; the rest keeps changing on its own.
                        let last = list.iter().position(|u| u == uri).map_or(0, |at| at + 1);
                        list.truncate(last.max(pinned.len()));
                        *pinned = list;
                    }
                }
            }
            "card-restore" => {
                self.pinned.remove(id);
                self.removed.remove(id);
            }
            "section" => toggle(&mut self.hidden, id),
            "size" if matches!(id, "s" | "m" | "l") => self.size = id.to_owned(),
            "hero" => self.banner = !self.banner,
            "shortcuts" => self.shortcuts = !self.shortcuts,
            "reset" => *self = Self::default(),
            _ => {}
        }
    }
}

/// Sections in the user's order; new ones go last. Hidden ones only show while editing.
pub fn arrange(sections: Vec<SectionData>, editing: bool) -> Vec<SectionData> {
    let layout = layout();
    let place = |s: &SectionData| layout.order.iter().position(|t| *t == s.title.as_str()).unwrap_or(usize::MAX);
    let mut list: Vec<SectionData> = sections
        .into_iter()
        .map(|mut s| {
            s.hidden = layout.hidden.iter().any(|t| *t == s.title.as_str());
            s
        })
        .filter(|s| editing || !s.hidden)
        .collect();
    list.sort_by_key(place);
    list
}

/// A section's cards: the pinned ones, then Spotify's, never the removed ones.
pub fn cards(title: &str, own: Vec<CardData>, library: &[CardData]) -> Vec<CardData> {
    let layout = layout();
    let none = Vec::new();
    let pinned = layout.pinned.get(title).unwrap_or(&none);
    let removed = layout.removed.get(title).unwrap_or(&none);
    let first: Vec<CardData> = pinned.iter().filter_map(|uri| own.iter().chain(library).find(|c| c.uri == uri.as_str()).cloned()).collect();
    let rest = own.into_iter().filter(|c| ![pinned, removed].iter().any(|l| l.iter().any(|u| *u == c.uri.as_str())));
    first.into_iter().chain(rest).collect()
}

/// The user's shortcuts, taken from Spotify's picks or the library.
pub fn quick(picks: &[CardData], library: &[CardData]) -> Vec<CardData> {
    match layout().quick {
        None => picks.to_vec(),
        Some(uris) => uris.iter().filter_map(|uri| picks.iter().chain(library).find(|c| c.uri == uri.as_str()).cloned()).collect(),
    }
}

fn show_options(app: &App) {
    let layout = layout();
    let store = app.global::<Store>();
    store.set_home_size(layout.size.as_str().into());
    store.set_home_hero(layout.banner);
    store.set_home_shortcuts(layout.shortcuts);
}

pub fn edit(app: &App, ctx: &Ctx, action: &str, id: &str) {
    let store = app.global::<Store>();
    if action == "edit" {
        store.set_home_editing(!store.get_home_editing());
        if store.get_home_editing() {
            store.set_home_filter("all".into());
        }
    } else {
        let (mut quick, titles) = state::home_shown();
        if let Some((title, _)) = id.split_once('\n') {
            quick = state::section_uris(title);
        }
        LAYOUT.with(|l| l.borrow_mut().change(action, id, quick, titles));
    }
    show_options(app);
    ctx.load_images(state::arrange_home(app));
    crate::prefs::persist(app);
}

pub fn install(app: &App, ctx: &Ctx) {
    let (ctx, weak) = (ctx.clone(), app.as_weak());
    app.global::<Store>().on_home_edit(move |action, id| {
        if let Some(app) = weak.upgrade() {
            edit(&app, &ctx, &action, &id);
        }
    });
}

pub fn set_choices(app: &App, library: &[CardData], shown: &[CardData]) {
    let left: Vec<CardData> = library.iter().filter(|c| !c.uri.is_empty() && !shown.iter().any(|s| s.uri == c.uri)).cloned().collect();
    app.global::<Store>().set_home_choices(ModelRc::new(VecModel::from(left)));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn shortcuts_and_sections_can_be_rearranged() {
        let mut l = Layout::default();
        l.change("right", "a", list(&["a", "b", "c"]), vec![]);
        assert_eq!(l.quick, Some(list(&["b", "a", "c"])));
        l.change("left", "b", l.quick.clone().unwrap(), vec![]);
        assert_eq!(l.quick, Some(list(&["b", "a", "c"])));
        l.change("remove", "a", l.quick.clone().unwrap(), vec![]);
        l.change("add", "z", l.quick.clone().unwrap(), vec![]);
        l.change("add", "z", l.quick.clone().unwrap(), vec![]);
        assert_eq!(l.quick, Some(list(&["b", "c", "z"])));

        l.order = list(&["Hoy no está"]);
        l.change("up", "Y", vec![], list(&["X", "Y"]));
        assert_eq!(l.order, list(&["Y", "X", "Hoy no está"]));
        l.change("section", "X", vec![], vec![]);
        LAYOUT.with(|s| *s.borrow_mut() = l.clone());
        let sections = |titles: &[&str]| titles.iter().map(|t| SectionData { title: (*t).into(), ..Default::default() }).collect::<Vec<_>>();
        let titles = |v: Vec<SectionData>| v.iter().map(|s| s.title.to_string()).collect::<Vec<_>>();
        assert_eq!(titles(arrange(sections(&["Nueva", "X", "Y"]), false)), list(&["Y", "Nueva"]));
        assert_eq!(titles(arrange(sections(&["Nueva", "X", "Y"]), true)), list(&["Y", "X", "Nueva"]));
        l.change("card-remove", "X\nno", list(&["a", "no", "b", "c"]), vec![]);
        l.change("card-left", "X\nb", list(&["a", "b", "c"]), vec![]);
        l.change("card-add", "X\nmine", vec![], vec![]);
        LAYOUT.with(|s| *s.borrow_mut() = l.clone());
        let deck = |uris: &[&str]| uris.iter().map(|u| CardData { uri: (*u).into(), ..Default::default() }).collect::<Vec<_>>();
        let uris = |v: Vec<CardData>| v.iter().map(|c| c.uri.to_string()).collect::<Vec<_>>();
        // The section changed on Spotify: new things come in, the removed one stays out.
        assert_eq!(uris(cards("X", deck(&["new", "no", "a", "b"]), &deck(&["mine"]))), list(&["mine", "b", "new", "a"]));
        assert_eq!(uris(cards("Y", deck(&["no", "a"]), &[])), list(&["no", "a"]));

        l.change("section", "X", vec![], vec![]);
        l.change("reset", "", vec![], vec![]);
        assert_eq!(l, Layout::default());
    }
}
