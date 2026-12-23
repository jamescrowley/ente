import { Stack } from "@mui/material";
import { isDesktop } from "ente-base/app";
import {
    TitledNestedSidebarDrawer,
    type NestedSidebarDrawerVisibilityProps,
} from "ente-base/components/mui/SidebarDrawer";
import { RowCard } from "ente-base/components/v2/RowCard";
import type { SidebarActionID } from "ente-new/photos/services/search/types";
import { t } from "i18next";
import React, { useCallback, useEffect } from "react";

export type FreeUpSpaceAction = Extract<
    SidebarActionID,
    | "freeUpSpace.deduplicate"
    | "freeUpSpace.largeFiles"
    | "freeUpSpace.similarImages"
>;

type FreeUpSpaceProps = NestedSidebarDrawerVisibilityProps & {
    onShowLargeFiles: () => void;
    onShowSimilarImages: () => void;
    onShowDuplicates: () => void;
    pendingAction?: FreeUpSpaceAction;
    onActionHandled?: (action?: FreeUpSpaceAction) => void;
};

export const FreeUpSpace: React.FC<FreeUpSpaceProps> = ({
    open,
    onClose,
    onRootClose,
    pendingAction,
    onActionHandled,
    onShowLargeFiles,
    onShowSimilarImages,
    onShowDuplicates,
}) => {
    const handleRootClose = useCallback(() => {
        onClose();
        onRootClose();
    }, [onClose, onRootClose]);

    const handleDeduplicate = useCallback(() => {
        onRootClose();
        onShowDuplicates();
    }, [onRootClose, onShowDuplicates]);

    const handleLargeFiles = useCallback(() => {
        onRootClose();
        onShowLargeFiles();
    }, [onRootClose, onShowLargeFiles]);

    const handleSimilarImages = useCallback(() => {
        onRootClose();
        onShowSimilarImages();
    }, [onRootClose, onShowSimilarImages]);

    useEffect(() => {
        if (!open || !pendingAction) return;
        switch (pendingAction) {
            case "freeUpSpace.deduplicate":
                handleDeduplicate();
                break;
            case "freeUpSpace.largeFiles":
                handleLargeFiles();
                break;
            case "freeUpSpace.similarImages":
                if (isDesktop) handleSimilarImages();
                break;
        }
        onActionHandled?.();
    }, [
        handleDeduplicate,
        handleLargeFiles,
        handleSimilarImages,
        open,
        onActionHandled,
        pendingAction,
    ]);

    return (
        <TitledNestedSidebarDrawer
            maxWidth="440px"
            {...{ open, onClose }}
            onRootClose={handleRootClose}
            title={t("free_up_space")}
            caption={t("free_up_space_caption")}
        >
            <Stack sx={{ px: 2, py: 1, gap: 1 }}>
                <RowCard
                    title={t("duplicates")}
                    subtitle={t("duplicates_subtitle")}
                    onClick={handleDeduplicate}
                />
                {isDesktop && (
                    <RowCard
                        title={t("similar_images_title")}
                        subtitle={t("similar_images_subtitle")}
                        onClick={handleSimilarImages}
                    />
                )}
                <RowCard
                    title={t("large_files_title")}
                    subtitle={t("large_files_subtitle")}
                    onClick={handleLargeFiles}
                />
            </Stack>
        </TitledNestedSidebarDrawer>
    );
};
