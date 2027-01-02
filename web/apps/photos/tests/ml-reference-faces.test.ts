import {
    minimumReferenceSimilarity,
    referenceGroups,
    referenceSimilarity,
} from "ente-new/photos/services/ml/reference-faces";
import { expect, it } from "vitest";

const face = (photo: number, angle: number) => {
    const radians = (angle * Math.PI) / 180;
    return {
        photo,
        embedding: new Float32Array([Math.cos(radians), Math.sin(radians)]),
    };
};

it("recovers a minority appearance missed by the median", () => {
    const faces = [0, 2, 4, 6, 80, 82, 84].map((angle, i) => face(i, angle));
    const groups = referenceGroups(faces);
    expect(
        referenceSimilarity(groups, [face(8, 85).embedding]),
    ).toBeGreaterThan(0.99);
    expect(referenceSimilarity(groups, [face(9, 140).embedding])).toBeLessThan(
        minimumReferenceSimilarity,
    );
});

it("requires three distinct photos for a reference group", () => {
    const groups = referenceGroups([
        face(1, 0),
        face(2, 2),
        face(3, 4),
        face(4, 80),
        face(4, 82),
        face(5, 84),
    ]);
    expect(referenceSimilarity(groups, [face(6, 85).embedding])).toBeLessThan(
        minimumReferenceSimilarity,
    );
});
