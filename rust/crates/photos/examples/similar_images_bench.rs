//! Measure a fresh encrypted index with clustered synthetic CLIP vectors.
#![expect(
    clippy::expect_used,
    reason = "Benchmark failures should abort the run"
)]

use std::{path::Path, time::Instant};

use ente_core::crypto::Key;
use ente_photos::similar_images::{self, Candidate, DEFAULT_DISTANCE, People};
use ente_vecdb::{StorageKind, VecDb};

const DIMS: usize = 512;
const PAGE: usize = 1000;

fn vector(mut seed: u64) -> Vec<f32> {
    let mut values: Vec<f32> = (0..DIMS)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed as i32) as f32 / i32::MAX as f32
        })
        .collect();
    let norm = values.iter().map(|value| value * value).sum::<f32>().sqrt();
    for value in &mut values {
        *value /= norm;
    }
    values
}

fn embedding(id: usize) -> Vec<f32> {
    // Each cluster contains 120 near-neighbors, exceeding the 100-result cap.
    let center = vector(1 + (id / 120) as u64 * 0x9E37_79B9);
    let noise = vector(1 + id as u64 * 0x85EB_CA6B);
    let weight = [0.01, 0.03, 0.1, 0.16][id % 4];
    center
        .into_iter()
        .zip(noise)
        .map(|(a, b)| a + weight * b)
        .collect()
}

fn disk_bytes(path: &Path) -> u64 {
    std::fs::read_dir(path)
        .expect("list scratch files")
        .map(|entry| {
            entry
                .expect("scratch entry")
                .metadata()
                .expect("scratch metadata")
                .len()
        })
        .sum()
}

fn main() {
    let mut args = std::env::args().skip(1);
    let count: usize = args
        .next()
        .expect("photo count")
        .parse()
        .expect("valid count");
    let storage = match args.next().as_deref() {
        Some("i8") => StorageKind::I8,
        Some("f32") => StorageKind::F32,
        _ => panic!("specify i8 or f32 storage"),
    };
    let exact = args.next().as_deref() == Some("exact");
    let directory = tempfile::tempdir().expect("scratch directory");
    let start = Instant::now();
    let index = VecDb::open_encrypted(
        &directory.path().join("clip.vecdb"),
        DIMS,
        Some(storage),
        &Key::generate(),
    )
    .expect("open encrypted index");
    let open = start.elapsed();
    let mut ingestion = std::time::Duration::ZERO;
    let mut disk = 0;
    let mut candidates = Vec::with_capacity(count);
    for first in (0..count).step_by(PAGE) {
        let range = first..(first + PAGE).min(count);
        let keys: Vec<_> = range.clone().map(|id| id.to_string()).collect();
        let vectors: Vec<_> = range.clone().map(embedding).collect();
        candidates.extend(range.map(|id| Candidate {
            file_id: id as i64,
            created_at_micros: id as i64,
        }));
        let start = Instant::now();
        index.bulk_add(&keys, &vectors).expect("ingest page");
        ingestion += start.elapsed();
        disk = disk.max(disk_bytes(directory.path()));
    }
    let start = Instant::now();
    if !exact {
        index.build_pending_graph(usize::MAX).expect("build graph");
    }
    let graph = start.elapsed();
    disk = disk.max(disk_bytes(directory.path()));
    let stats = index.stats().expect("index stats");
    let start = Instant::now();
    let groups = similar_images::groups_in_index(
        &index,
        &candidates,
        &People::new(),
        DEFAULT_DISTANCE,
        exact,
    )
    .expect("group photos");
    let grouping = start.elapsed();
    disk = disk.max(disk_bytes(directory.path()));
    let members: usize = groups.iter().map(|group| group.file_ids.len()).sum();
    let start = Instant::now();
    index.delete().expect("delete index");
    directory.close().expect("delete scratch directory");
    let cleanup = start.elapsed();
    println!(
        "{count} {storage} exact={exact}: open={open:?} ingestion={ingestion:?} graph={graph:?} grouping={grouping:?} cleanup={cleanup:?} groups={} grouped={members} sampled_disk_bytes={disk} index_memory_bytes={}",
        groups.len(),
        stats.approximate_memory_bytes
    );
}
