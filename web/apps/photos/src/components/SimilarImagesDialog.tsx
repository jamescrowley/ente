import { findSimilarImagesForFile } from "@/services/similar-images";
import {
    Dialog,
    DialogContent,
    DialogTitle,
    styled,
    Typography,
} from "@mui/material";
import { DialogCloseIconButton } from "ente-base/components/mui/DialogCloseIconButton";
import log from "ente-base/log";
import { FileViewer } from "ente-gallery/components/viewer/FileViewer";
import type { EnteFile } from "ente-media/file";
import { fileFileName } from "ente-media/file-metadata";
import {
    BaseTileButton,
    ItemCard,
    TileBottomTextOverlay,
} from "ente-new/photos/components/Tiles";
import { t } from "i18next";
import { useCallback, useEffect, useState } from "react";

const Tile = styled(BaseTileButton)({ width: 144, height: 144 });

export const SimilarImagesDialog = ({
    source,
    onClose,
}: {
    source: EnteFile;
    onClose: () => void;
}) => {
    const [matches, setMatches] = useState<EnteFile[]>();
    const [message, setMessage] = useState("similar_images_scanning");
    const [preview, setPreview] = useState<number>();
    const closePreview = useCallback(() => setPreview(undefined), []);

    useEffect(() => {
        const controller = new AbortController();
        void findSimilarImagesForFile(source.id, controller.signal)
            .then((files) => {
                if (controller.signal.aborted) return;
                setMatches(files);
                setMessage(
                    files
                        ? "similar_images_no_matches"
                        : "similar_images_source_missing",
                );
            })
            .catch((error: unknown) => {
                if (controller.signal.aborted) return;
                log.error("Failed to find similar images for photo", error);
                setMessage("similar_images_lookup_failed");
            });
        return () => {
            controller.abort();
        };
    }, [source.id]);

    if (preview !== undefined && matches) {
        return (
            <FileViewer
                open
                files={matches}
                initialIndex={preview}
                onClose={closePreview}
                onVisualFeedback={() => undefined}
            />
        );
    }

    return (
        <Dialog open onClose={onClose} fullWidth maxWidth="md">
            <DialogTitle>
                {t("similar_images_title")}
                <DialogCloseIconButton onClose={onClose} />
            </DialogTitle>
            <DialogContent sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
                {matches?.length ? (
                    matches.map((file, index) => (
                        <ItemCard
                            key={file.id}
                            coverFile={file}
                            TileComponent={Tile}
                            onClick={() => setPreview(index)}
                        >
                            <TileBottomTextOverlay>
                                <Typography sx={{ fontSize: 12 }} noWrap>
                                    {fileFileName(file)}
                                </Typography>
                            </TileBottomTextOverlay>
                        </ItemCard>
                    ))
                ) : (
                    <Typography role="status">{t(message)}</Typography>
                )}
            </DialogContent>
        </Dialog>
    );
};
