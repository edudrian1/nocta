use crate::{App, CardData, SectionData, Store, state};
use serde::{Deserialize, Serialize};
use slint::{ComponentHandle, ModelRc, VecModel};
use std::cell::RefCell;

/// How the user arranged Home. Sections go by title, the only name Spotify gives them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Layout {
    /// None follows Spotify's own picks.
    pub quick: Option<Vec<String>>,
    pub order: Vec<String>,
    pub hidden: Vec<String>,
    pub size: String,
    pub hero: bool,
    pub shortcuts: bool,
}

impl Default for Layout {
    fn default() -> Self {
        Self { quick: None, order: Vec::new(), hidden: Vec::new(), size: "m".into(), hero: true, shortcuts: true }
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
            "section" => toggle(&mut self.hidden, id),
            "size" if matches!(id, "s" | "m" | "l") => self.size = id.to_owned(),
            "hero" => self.hero = !self.hero,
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
    store.set_home_hero(layout.hero);
    store.set_home_shortcuts(layout.shortcuts);
}

pub fn refresh(app: &App) {
    show_options(app);
    state::arrange_home(app);
}

pub fn install(app: &App) {
    let weak = app.as_weak();
    app.global::<Store>().on_home_edit(move |action, id| {
        let Some(app) = weak.upgrade() else { return };
        let store = app.global::<Store>();
        if action == "edit" {
            store.set_home_editing(!store.get_home_editing());
            if store.get_home_editing() {
                store.set_home_filter("all".into());
            }
        } else {
            let (quick, titles) = state::home_shown();
            LAYOUT.with(|l| l.borrow_mut().change(&action, &id, quick, titles));
        }
        refresh(&app);
        crate::prefs::persist(&app);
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
        l.change("section", "X", vec![], vec![]);
        l.change("reset", "", vec![], vec![]);
        assert_eq!(l, Layout::default());
    }
}
