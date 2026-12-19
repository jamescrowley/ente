use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap, HashSet},
};

use anyhow::{Context, Result, ensure};
use dialoguer::{Confirm, console::Term};
use ente_core::{Session, crypto::Key};
use ente_photos::{
    collections::{Collection, Kind as AlbumKind, Visibility},
    dedup::{self, RemovalCollection, RemovalFile},
    files::File,
    similar_images::{self, Candidate, Group, RemovalCandidate},
};
use serde_json::json;

use crate::{
    args::{Options, SimilarCommand, SimilarListArgs, SimilarMatch, SimilarSort},
    core_db::SqliteResult,
    output::{self, SimilarFileView, SimilarGroupView},
};

use super::{
    ml, people, photo_time,
    replica::{Entry, Replica},
};

struct Albums {
    hidden: Vec<Collection>,
    favorites: Vec<Collection>,
}

struct Scope {
    files: HashMap<i64, File>,
    memberships: HashMap<i64, Vec<i64>>,
    candidates: Vec<Candidate>,
    unreadable: HashMap<i64, anyhow::Error>,
    favorites: HashSet<i64>,
}

pub fn validate(command: &SimilarCommand, options: &Options) -> Result<()> {
    if let SimilarCommand::Remove { dry_run, yes, .. } = command {
        ensure!(
            !options.offline,
            "similar photo removal requires network access"
        );
        ensure!(
            *dry_run || *yes || options.can_prompt(),
            "similar photo removal requires confirmation; supply --yes when running without interactive prompts"
        );
    }
    Ok(())
}

pub async fn run(
    command: SimilarCommand,
    album: Option<i64>,
    mut incomplete: bool,
    cache: &mut ml::Cache,
    session: &Session,
    replica: &mut Replica<'_>,
    options: &Options,
) -> Result<()> {
    let albums = albums(replica, session.user_id)?;
    if album.is_some() && !options.offline {
        replica.sync_files(session, &albums.favorites).await?;
        replica.sync_files(session, &albums.hidden).await?;
    }
    if album.is_some() && options.offline {
        for needed in albums.hidden.iter().chain(&albums.favorites) {
            ensure!(
                replica.files_synced_to(needed.id)?.is_some(),
                "files for album {:?} have not finished syncing; run the command online first",
                needed.name
            );
        }
    }
    let scope = scope(replica, album, &albums, session.user_id)?;
    let candidate_ids: HashSet<i64> = scope.files.keys().copied().collect();
    cache
        .download(replica, &candidate_ids, session, options)
        .await?;
    let pending = cache.pending()?;
    let missing = pending
        .iter()
        .filter(|id| candidate_ids.contains(id) || scope.unreadable.contains_key(id))
        .count();
    incomplete |= ml::report_missing(missing, options);
    let indexed = cache.indexed()?;
    for (id, error) in &scope.unreadable {
        if indexed.contains(id) || pending.contains(id) {
            eprintln!("file {id}: {error:#}");
            incomplete = true;
        }
    }
    let people = people::by_file(replica.db, &mut incomplete)?;
    let matching = match &command {
        SimilarCommand::List(args) => &args.matching,
        SimilarCommand::Remove { matching, .. } => matching,
    };
    let partitions = matching_partitions(&scope, &matching.match_by);
    let partitions: Vec<&[Candidate]> = if matching.match_by.is_empty() {
        vec![&scope.candidates]
    } else {
        partitions.values().map(Vec::as_slice).collect()
    };
    let mut groups = cache.similar(&partitions, &people, matching.threshold, matching.exact)?;
    for group in &mut groups {
        group.file_ids.sort_by(|a, b| {
            let (a, b) = (&scope.files[a], &scope.files[b]);
            let favorite = |file: &File| scope.favorites.contains(&file.id);
            (Reverse(favorite(a)), Reverse(a.size), &a.name, a.id).cmp(&(
                Reverse(favorite(b)),
                Reverse(b.size),
                &b.name,
                b.id,
            ))
        });
    }
    match command {
        SimilarCommand::List(args) => {
            list(&args, &scope, &groups, options)?;
            ensure!(!incomplete, "similar photos list is incomplete");
            Ok(())
        }
        SimilarCommand::Remove { dry_run, yes, .. } => {
            ensure!(
                !incomplete,
                "similar photos list is incomplete; cannot remove photos"
            );
            remove(&scope, &groups, dry_run, yes, session, replica, options).await
        }
    }
}

fn list(args: &SimilarListArgs, scope: &Scope, groups: &[Group], options: &Options) -> Result<()> {
    let mut views = Vec::with_capacity(groups.len());
    for group in groups {
        let files: Vec<_> = group.file_ids.iter().map(|id| &scope.files[id]).collect();
        let newest = files.iter().map(|file| photo_time(file)).max();
        let files = files
            .into_iter()
            .map(|file| {
                SimilarFileView::new(file, photo_time(file), scope.favorites.contains(&file.id))
            })
            .collect::<Result<Vec<_>>>()?;
        let view = SimilarGroupView::new(group, files);
        views.push((newest, view));
    }
    match args.sort {
        SimilarSort::Size => views.sort_by_key(|(_, view)| Reverse(view.size_bytes)),
        SimilarSort::Date => {
            views.sort_by_key(|(newest, view)| (Reverse(*newest), Reverse(view.size_bytes)))
        }
        SimilarSort::Count => views.sort_by_key(|(_, view)| Reverse(view.files.len())),
    }
    let views: Vec<_> = views.into_iter().map(|(_, view)| view).collect();
    output::similar(&views, &args.list, options.json)
}

async fn remove(
    scope: &Scope,
    groups: &[Group],
    dry_run: bool,
    yes: bool,
    session: &Session,
    replica: &mut Replica<'_>,
    options: &Options,
) -> Result<()> {
    let albums = replica.collections(None, None, |rows| {
        rows.map(|row| {
            let entry = row?;
            let album = entry
                .value
                .with_context(|| format!("album {} is unavailable", entry.id))?;
            Ok((album.id, album))
        })
        .collect::<Result<HashMap<_, _>>>()
    })?;
    let candidates: Vec<Vec<_>> = groups
        .iter()
        .map(|group| {
            group
                .file_ids
                .iter()
                .map(|id| RemovalCandidate {
                    file_id: *id,
                    collection_ids: &scope.memberships[id],
                    favorite: scope.favorites.contains(id),
                })
                .collect()
        })
        .collect();
    let plan = similar_images::plan_removal(&candidates);
    let trash: HashSet<_> = plan.trash_ids.iter().copied().collect();
    for addition in &plan.additions {
        let album = albums
            .get(&addition.collection_id)
            .with_context(|| format!("album {} is unavailable", addition.collection_id))?;
        ensure!(
            album.owner_id == session.user_id,
            "removal would lose membership in album {} owned by another user",
            album.id
        );
    }
    let mut retained_ids = Vec::new();
    let mut files = Vec::new();
    let mut reclaimable_bytes = 0u64;
    for group in groups
        .iter()
        .filter(|group| group.file_ids.iter().any(|id| trash.contains(id)))
    {
        for id in &group.file_ids {
            let file = &scope.files[id];
            let memberships = &scope.memberships[id];
            ensure!(
                memberships.iter().all(|album| albums.contains_key(album)),
                "file {id} has an unavailable album"
            );
            let collection_id = if trash.contains(id) {
                reclaimable_bytes = reclaimable_bytes
                    .checked_add(file.size.unwrap_or(0))
                    .context("similar photo size exceeds the supported range")?;
                memberships.iter().find(|album| {
                    albums
                        .get(*album)
                        .is_some_and(|a| a.owner_id == session.user_id)
                })
            } else {
                retained_ids.push(id.to_string());
                memberships.first()
            }
            .with_context(|| format!("file {id} has no eligible album"))?;
            files.push(RemovalFile {
                id: *id,
                collection_id: *collection_id,
                key: Key::from_bytes(*file.key.as_bytes()),
            });
            eprintln!(
                "{} {id} {}",
                if trash.contains(id) { "trash" } else { "keep" },
                output::escape_controls(&file.name)
            );
        }
    }
    for addition in &plan.additions {
        eprintln!(
            "Add files {:?} to album {}",
            addition.file_ids, addition.collection_id
        );
    }
    if !dry_run && !trash.is_empty() {
        if !yes {
            ensure!(
                Confirm::new()
                    .with_prompt(format!("Move {} similar photos to trash?", trash.len()))
                    .default(false)
                    .interact_on(&Term::stderr())?,
                "cancelled"
            );
        }
        let albums: Vec<_> = albums
            .into_values()
            .map(|album| RemovalCollection {
                id: album.id,
                key: album.key,
            })
            .collect();
        dedup::execute_removal(session, &plan, &albums, &files, |progress| {
            eprintln!("Completed {}/{} removal steps.", progress.completed, progress.total);
        }).await.context("similar photo removal did not finish; some changes may have completed; preview again before retrying")?;
        replica
            .sync_collections(session)
            .await
            .context("similar photos were moved to trash, but refreshing albums failed")?;
        let (_, incomplete) = super::sync_files(None, session, replica, options)
            .await
            .context("similar photos were moved to trash, but refreshing files failed")?;
        ensure!(
            !incomplete,
            "similar photos were moved to trash, but refreshing albums was incomplete"
        );
    }
    output::action(
        options.json,
        &json!({
            "dryRun": dry_run,
            "retainedIds": retained_ids,
            "trashIds": plan.trash_ids.iter().map(i64::to_string).collect::<Vec<_>>(),
            "additions": plan.additions.iter().map(|addition| json!({"albumId": addition.collection_id.to_string(), "fileIds": addition.file_ids.iter().map(i64::to_string).collect::<Vec<_>>() })).collect::<Vec<_>>(),
            "reclaimableBytes": reclaimable_bytes,
        }),
        &format!(
            "{} {} similar photos to trash.",
            if dry_run { "Would move" } else { "Moved" },
            trash.len()
        ),
    )
}

fn matching_partitions<'a>(
    scope: &'a Scope,
    fields: &[SimilarMatch],
) -> BTreeMap<(Option<&'a str>, Option<&'a str>), Vec<Candidate>> {
    let mut partitions = BTreeMap::new();
    if fields.is_empty() {
        return partitions;
    }
    let match_name = fields.contains(&SimilarMatch::Name);
    let match_date = fields.contains(&SimilarMatch::DateTime);
    for candidate in &scope.candidates {
        let file = &scope.files[&candidate.file_id];
        let date = file.date_time.as_deref().filter(|date| !date.is_empty());
        if match_date && date.is_none() {
            continue;
        }
        let key = (
            match_name.then_some(file.name.as_str()),
            if match_date { date } else { None },
        );
        partitions
            .entry(key)
            .or_insert_with(Vec::new)
            .push(*candidate);
    }
    partitions
}

fn albums(replica: &Replica<'_>, user_id: i64) -> Result<Albums> {
    replica.collections(None, None, |rows| {
        let mut albums = Albums {
            hidden: Vec::new(),
            favorites: Vec::new(),
        };
        for row in rows {
            let entry = row?;
            let album = entry.value.with_context(|| {
                format!(
                    "cannot list similar photos: album {} is unavailable, so its hidden photos cannot be left out",
                    entry.id
                )
            })?;
            if matches!(album.visibility, Visibility::Hidden) {
                albums.hidden.push(album);
            } else if album.kind == AlbumKind::Favorites && album.owner_id == user_id {
                albums.favorites.push(album);
            }
        }
        Ok(albums)
    })
}

fn scope(
    replica: &Replica<'_>,
    album: Option<i64>,
    albums: &Albums,
    user_id: i64,
) -> Result<Scope> {
    let mut favorites = HashSet::new();
    for favorite in &albums.favorites {
        favorites.extend(replica.file_ids(Some(favorite.id))?);
    }
    let hidden: HashSet<i64> = albums.hidden.iter().map(|album| album.id).collect();
    let mut files = HashMap::new();
    let mut memberships = HashMap::new();
    let mut candidates = Vec::new();
    let mut unreadable = HashMap::new();
    let read = |rows: &mut dyn Iterator<Item = SqliteResult<Entry>>| -> Result<()> {
        for row in rows {
            let entry = row?;
            if similar_images::in_hidden_album(&entry.album_ids, &hidden) {
                continue;
            }
            match entry.file {
                Ok(file) => {
                    if let Some(candidate) =
                        similar_images::candidate(&file, &entry.album_ids, &hidden, user_id)
                    {
                        candidates.push(candidate);
                        memberships.insert(file.id, entry.album_ids);
                        files.insert(file.id, file);
                    }
                }
                Err(error) => {
                    unreadable.insert(entry.id, error);
                }
            }
        }
        Ok(())
    };
    match album {
        Some(id) => replica.files_with_ids(None, &replica.file_ids(Some(id))?, read)?,
        None => replica.files(None, None, None, read)?,
    }
    Ok(Scope {
        files,
        memberships,
        candidates,
        unreadable,
        favorites,
    })
}
