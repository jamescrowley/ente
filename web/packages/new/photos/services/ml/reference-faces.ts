import { dotProduct } from "./math";

interface ReferenceFace {
    photo: number;
    embedding: Float32Array;
}

const minimumPhotos = 3;
export const minimumReferenceSimilarity = 0.8;

// Split one assigned cluster around two distant faces. Use the mean of
// each supported group so a single unusual face cannot drive a match.
export const referenceGroups = (faces: ReferenceFace[]) => {
    if (faces.length < 2 * minimumPhotos) return [];
    const sum = new Float32Array(faces[0]!.embedding.length);
    for (const { embedding } of faces) {
        for (let i = 0; i < sum.length; i++) sum[i]! += embedding[i]!;
    }
    const furthest = (direction: Float32Array) =>
        faces.reduce(
            (best, { embedding }) =>
                dotProduct(embedding, direction) < dotProduct(best, direction)
                    ? embedding
                    : best,
            faces[0]!.embedding,
        );
    const first = furthest(sum);
    const second = furthest(first);
    if (dotProduct(first, second) >= minimumReferenceSimilarity) return [];

    const groups = [
        new Map<number, Float32Array>(),
        new Map<number, Float32Array>(),
    ];
    for (const { photo, embedding } of faces) {
        const group =
            dotProduct(embedding, first) >= dotProduct(embedding, second)
                ? groups[0]!
                : groups[1]!;
        if (!group.has(photo)) group.set(photo, embedding);
    }
    return groups
        .filter((group) => group.size >= minimumPhotos)
        .map((group) => Array.from(group.values()));
};

export const referenceSimilarity = (
    groups: Float32Array[][],
    candidate: Float32Array[],
) => {
    if (!candidate.length || !groups.length) return undefined;
    let best = -1;
    for (const group of groups) {
        let total = 0;
        for (const face of candidate) {
            for (const reference of group) total += dotProduct(face, reference);
        }
        const similarity = total / (group.length * candidate.length);
        best = Math.max(best, similarity);
    }
    return best;
};
