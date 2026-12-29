import type {
    ElectronMLWorker,
    SimilarImagesBatch,
    SimilarImagesCandidate,
    SimilarImagesGroup,
    SimilarImagesPersonRecord,
} from "ente-base/types/ipc";
import { savedCGroups } from "../user-entity";
import type { LocalCLIPIndex } from "./clip";
import { clipIndexRevision, savedCLIPIndexesForFileIDs } from "./db";

const dimensions = 512;
const pageSize = 1000;

export interface SimilarImagesProgress {
    phase: "reading" | "grouping";
    processed: number;
    checked: number;
    total: number;
}

export interface SimilarImagesScanResult {
    groups: SimilarImagesGroup[];
    checked: number;
    stale: boolean;
}

export const packSimilarImagesBatch = (
    indexes: LocalCLIPIndex[],
): SimilarImagesBatch => {
    const fileIDs: number[] = [];
    const embeddings = new Float32Array(indexes.length * dimensions);
    for (const { fileID, embedding } of indexes) {
        if (
            !Number.isSafeInteger(fileID) ||
            fileID <= 0 ||
            !Array.isArray(embedding) ||
            embedding.length !== dimensions ||
            !embedding.every(Number.isFinite)
        )
            continue;
        const start = fileIDs.length * dimensions;
        embeddings.set(embedding, start);
        const packed = embeddings.subarray(start, start + dimensions);
        // Conversion from double precision can overflow even a finite number.
        if (
            !packed.every(Number.isFinite) ||
            !packed.some((value) => value !== 0)
        )
            continue;
        fileIDs.push(fileID);
    }
    return {
        fileIDs,
        embeddings: embeddings.subarray(0, fileIDs.length * dimensions),
    };
};

const personRecords = async (): Promise<SimilarImagesPersonRecord[]> =>
    (await savedCGroups()).map(({ id, updatedAt, data }) => ({
        id,
        updatedAt,
        data: JSON.stringify({
            assigned: data.assigned,
            rejectedFaceIDs: data.rejectedFaceIDs,
        }),
    }));

const peopleRevision = (
    people: Pick<SimilarImagesPersonRecord, "id" | "updatedAt">[],
) => JSON.stringify(people.map(({ id, updatedAt }) => [id, updatedAt]).sort());

export const runSimilarImagesScan = async (
    electron: Pick<
        ElectronMLWorker,
        | "beginSimilarImagesScan"
        | "addSimilarImagesBatch"
        | "finishSimilarImagesScan"
        | "cancelSimilarImagesScan"
    >,
    id: string,
    candidates: SimilarImagesCandidate[],
    signal: AbortSignal,
    onProgress: (progress: SimilarImagesProgress) => void,
    sourceID?: number,
): Promise<SimilarImagesScanResult> => {
    const revision = clipIndexRevision();
    const people = sourceID === undefined ? await personRecords() : [];
    let checked = 0;
    const total = candidates.length;
    signal.throwIfAborted();
    if (!total) return { groups: [], checked, stale: false };
    try {
        await electron.beginSimilarImagesScan(id);
        for (let first = 0; first < total; first += pageSize) {
            signal.throwIfAborted();
            const page = candidates.slice(first, first + pageSize);
            const batch = packSimilarImagesBatch(
                await savedCLIPIndexesForFileIDs(
                    page.map(({ fileId }) => fileId),
                ),
            );
            signal.throwIfAborted();
            if (batch.fileIDs.length) {
                // Electron's MessagePortMain cannot receive an ArrayBuffer in
                // the transfer list. One packed page bounds structured-clone
                // copies to about 2 MiB.
                await electron.addSimilarImagesBatch(id, batch);
                checked += batch.fileIDs.length;
            }
            onProgress({
                phase: "reading",
                processed: first + page.length,
                checked,
                total,
            });
        }
        signal.throwIfAborted();
        onProgress({ phase: "grouping", processed: total, checked, total });
        const groups = await electron.finishSimilarImagesScan(
            id,
            sourceID === undefined ? candidates : [],
            people,
            sourceID,
        );
        signal.throwIfAborted();
        const currentPeople =
            sourceID === undefined ? await savedCGroups() : [];
        return {
            groups,
            checked,
            stale:
                revision !== clipIndexRevision() ||
                peopleRevision(people) !== peopleRevision(currentPeople),
        };
    } finally {
        await electron.cancelSimilarImagesScan(id);
    }
};
