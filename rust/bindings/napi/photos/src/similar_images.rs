use ente_core::crypto::Key;
use ente_photos::{ml_store::Index, people, similar_images as shared};
use ente_vecdb::VecDb;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use tempfile::TempDir;

#[napi(object)]
pub struct SimilarImageEmbedding {
    pub file_id: i64,
    pub embedding: Float32Array,
}

#[napi(object)]
pub struct SimilarImageCandidate {
    pub file_id: i64,
    pub created_at_micros: i64,
    pub partition: Option<String>,
    pub people: Vec<String>,
}

#[napi(object)]
pub struct SimilarImageGroup {
    pub file_ids: Vec<i64>,
    pub furthest_distance: f64,
    pub tier: String,
}

#[napi(object)]
pub struct SimilarImagePersonRecord {
    pub id: String,
    pub updated_at: i64,
    pub data: String,
}

#[napi(object)]
pub struct SimilarImagePersonAssignment {
    pub file_id: i64,
    pub people: Vec<String>,
}

/// Resolve synced face assignments using the same conflict rules as the CLI.
#[napi]
pub fn similar_image_people(
    records: Vec<SimilarImagePersonRecord>,
) -> Result<Vec<SimilarImagePersonAssignment>> {
    let parsed = records
        .iter()
        .map(|record| people::Person::from_json(&record.data))
        .collect::<people::Result<Vec<_>>>()
        .map_err(native_error)?;
    Ok(people::face_people(
        records
            .iter()
            .zip(&parsed)
            .map(|(record, person)| (record.id.as_str(), record.updated_at, person)),
    )
    .into_iter()
    .map(|(file_id, people)| SimilarImagePersonAssignment {
        file_id,
        people: people.into_iter().collect(),
    })
    .collect())
}

struct ScratchIndex {
    index: VecDb,
    directory: TempDir,
}

impl ScratchIndex {
    fn close(self) -> Result<()> {
        let deleted = self.index.delete();
        let removed = self.directory.close();
        deleted.map_err(native_error)?;
        removed.map_err(native_error)
    }
}

/// A per-scan, encrypted CLIP index. Add bounded batches, then finish once.
#[napi]
pub struct SimilarImagesIndex {
    scratch: Option<ScratchIndex>,
}

#[napi]
impl SimilarImagesIndex {
    #[napi(constructor)]
    pub fn new(scratch_root: String) -> Result<Self> {
        let directory = tempfile::Builder::new()
            .prefix("ente-similar-images-")
            .tempdir_in(scratch_root)
            .map_err(native_error)?;
        let index = VecDb::open_encrypted(
            &directory.path().join("clip.vecdb"),
            Index::Clip.dims(),
            None,
            &Key::generate(),
        )
        .map_err(native_error)?;
        Ok(Self {
            scratch: Some(ScratchIndex { index, directory }),
        })
    }

    #[napi]
    pub fn add(&self, rows: Vec<SimilarImageEmbedding>) -> Result<()> {
        let scratch = self.scratch.as_ref().ok_or_else(closed_error)?;
        let (keys, vectors): (Vec<_>, Vec<_>) = rows
            .into_iter()
            .map(|row| (row.file_id.to_string(), row.embedding.to_vec()))
            .unzip();
        scratch
            .index
            .bulk_add(&keys, &vectors)
            .map_err(native_error)
    }

    #[napi(ts_return_type = "Promise<SimilarImageGroup[]>")]
    pub fn finish(
        &mut self,
        candidates: Vec<SimilarImageCandidate>,
        max_distance: f64,
        exact: bool,
    ) -> Result<AsyncTask<SimilarImagesTask>> {
        let scratch = self.scratch.take().ok_or_else(closed_error)?;
        let people = candidates
            .iter()
            .map(|candidate| {
                (
                    candidate.file_id,
                    candidate.people.iter().cloned().collect(),
                )
            })
            .collect();
        let mut partitions = std::collections::BTreeMap::new();
        for candidate in candidates {
            partitions
                .entry(candidate.partition)
                .or_insert_with(Vec::new)
                .push(shared::Candidate {
                    file_id: candidate.file_id,
                    created_at_micros: candidate.created_at_micros,
                });
        }
        Ok(AsyncTask::new(SimilarImagesTask {
            scratch: Some(scratch),
            partitions: partitions.into_values().collect(),
            people,
            max_distance,
            exact,
        }))
    }

    #[napi]
    pub fn close(&mut self) -> Result<()> {
        if let Some(scratch) = self.scratch.take() {
            scratch.close()?;
        }
        Ok(())
    }
}

pub struct SimilarImagesTask {
    scratch: Option<ScratchIndex>,
    partitions: Vec<Vec<shared::Candidate>>,
    people: shared::People,
    max_distance: f64,
    exact: bool,
}

impl Task for SimilarImagesTask {
    type Output = Vec<shared::Group>;
    type JsValue = Vec<SimilarImageGroup>;

    fn compute(&mut self) -> Result<Self::Output> {
        let scratch = self.scratch.take().ok_or_else(closed_error)?;
        // Each partition has its own seeds and neighbor limit, sharing one index.
        let groups = self
            .partitions
            .iter()
            .filter(|part| part.len() > 1)
            .try_fold(Vec::new(), |mut groups, candidates| {
                groups.extend(shared::groups_in_index(
                    &scratch.index,
                    candidates,
                    &self.people,
                    self.max_distance,
                    self.exact,
                )?);
                Ok::<_, ente_photos::ml_store::Error>(groups)
            });
        let cleanup = scratch.close();
        let groups = groups.map_err(native_error)?;
        cleanup?;
        Ok(groups)
    }

    fn resolve(&mut self, _env: Env, groups: Self::Output) -> Result<Self::JsValue> {
        Ok(groups
            .into_iter()
            .map(|group| SimilarImageGroup {
                tier: group.tier().name().to_owned(),
                file_ids: group.file_ids,
                furthest_distance: group.furthest_distance,
            })
            .collect())
    }
}

fn closed_error() -> Error {
    Error::from_reason("Similar images index is closed")
}

fn native_error(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}
