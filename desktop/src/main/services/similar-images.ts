import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type * as MLNative from "../../../rust-bindings";

export const similarImagesScratchRoot = (userDataPath: string) =>
    path.join(userDataPath, "similar-images-scratch");

export const purgeSimilarImagesScratch = (root: string) =>
    rmSync(root, { recursive: true, force: true });

const dimensions = 512;
const maxBatchSize = 1000;
const validFileID = (id: number) => Number.isSafeInteger(id) && id > 0;

type Candidate = Omit<MLNative.SimilarImageCandidate, "people">;

interface Scan {
    id: string;
    index: MLNative.SimilarImagesIndex;
    cancelled: boolean;
    finishing?: Promise<MLNative.SimilarImageGroup[]>;
}

/** Owns one scan in the ML utility process. The root is reserved for scratch indexes. */
export const createSimilarImagesScanner = (
    native: () => typeof MLNative,
    scratchRoot: string,
) => {
    let active: Scan | undefined;
    let prepared = false;

    const prepare = () => {
        if (prepared) return;
        // The main process replaces the previous ML utility process before
        // starting this one. Recover its abandoned encrypted scan directories.
        purgeSimilarImagesScratch(scratchRoot);
        mkdirSync(scratchRoot, { recursive: true });
        prepared = true;
    };

    const getScan = (id: string) => {
        if (active?.id !== id || active.cancelled || active.finishing) {
            throw new Error("Similar images scan is no longer active");
        }
        return active;
    };

    const beginSimilarImagesScan = async (id: string) => {
        if (active?.cancelled && active.finishing) {
            // The async native task owns the index until it finishes.
            await active.finishing.catch(() => undefined);
        }
        if (active) throw new Error("A similar images scan is already running");
        prepare();
        active = {
            id,
            index: new (native().SimilarImagesIndex)(scratchRoot),
            cancelled: false,
        };
    };

    const addSimilarImagesBatch = (
        id: string,
        {
            fileIDs,
            embeddings,
        }: { fileIDs: number[]; embeddings: Float32Array },
    ) => {
        const { index } = getScan(id);
        if (
            fileIDs.length > maxBatchSize ||
            embeddings.length !== fileIDs.length * dimensions ||
            !(embeddings instanceof Float32Array) ||
            !fileIDs.every(validFileID) ||
            new Set(fileIDs).size !== fileIDs.length
        ) {
            throw new Error("Invalid similar images batch");
        }
        // Subarrays share the packed IPC buffer until the synchronous add copies
        // them into the encrypted index.
        index.add(
            fileIDs.map((fileId, i) => ({
                fileId,
                embedding: embeddings.subarray(
                    i * dimensions,
                    (i + 1) * dimensions,
                ),
            })),
        );
    };

    const finishSimilarImagesScan = async (
        id: string,
        candidates: Candidate[],
        people: MLNative.SimilarImagePersonRecord[],
        sourceID?: number,
    ) => {
        const scan = getScan(id);
        try {
            if (
                (sourceID !== undefined && !validFileID(sourceID)) ||
                !candidates.every(
                    ({ fileId, createdAtMicros }) =>
                        validFileID(fileId) &&
                        Number.isSafeInteger(createdAtMicros),
                )
            ) {
                throw new Error("Invalid similar images candidates");
            }
            const byFile = new Map(
                native()
                    .similarImagePeople(people)
                    .map(({ fileId, people }) => [fileId, people]),
            );
            scan.finishing = scan.index.finish(
                candidates.map((candidate) => ({
                    ...candidate,
                    people: byFile.get(candidate.fileId) ?? [],
                })),
                0.04,
                false,
                sourceID,
            );
            const groups = await scan.finishing;
            if (scan.cancelled)
                throw new Error("Similar images scan cancelled");
            return groups;
        } finally {
            try {
                scan.index.close();
            } finally {
                if (active === scan) active = undefined;
            }
        }
    };

    const cancelSimilarImagesScan = (id: string) => {
        if (active?.id !== id) return;
        active.cancelled = true;
        if (!active.finishing) {
            try {
                active.index.close();
            } finally {
                active = undefined;
            }
        }
    };

    const dispose = () => {
        if (active) cancelSimilarImagesScan(active.id);
    };

    return {
        prepare,
        beginSimilarImagesScan,
        addSimilarImagesBatch,
        finishSimilarImagesScan,
        cancelSimilarImagesScan,
        dispose,
    };
};
