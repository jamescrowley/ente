import { usePhotosNavigation } from "@/components/gallery/navigation/PhotosNavigationContext";
import { SectionBackButton } from "@/components/gallery/SectionBackButton";
import { FaceConsent } from "@/components/sidebar/preferences/MLSettings";
import {
    findSimilarImages,
    similarImageSelectionSummary,
    sortSimilarImageGroups,
    suggestedSimilarImageSelection,
    toggleSimilarImageSelection,
    type SimilarImageGroup,
    type SimilarImageItem,
    type SimilarImagesResult,
    type SimilarImagesSort,
} from "@/services/similar-images";
import {
    Alert,
    Box,
    Button,
    Checkbox,
    LinearProgress,
    MenuItem,
    Stack,
    styled,
    Tab,
    Tabs,
    TextField,
    Typography,
} from "@mui/material";
import { CenteredFill } from "ente-base/components/containers";
import { ActivityIndicator } from "ente-base/components/mui/ActivityIndicator";
import { useBaseContext } from "ente-base/context";
import log from "ente-base/log";
import type { SimilarImagesTier } from "ente-base/types/ipc";
import { FileViewer } from "ente-gallery/components/viewer/FileViewer";
import { formattedByteSize } from "ente-gallery/utils/units";
import type { EnteFile } from "ente-media/file";
import { fileFileName } from "ente-media/file-metadata";
import {
    BaseTileButton,
    ItemCard,
    TileBottomTextOverlay,
} from "ente-new/photos/components/Tiles";
import { useMLStatusSnapshot } from "ente-new/photos/components/utils/use-snapshot";
import { enableML } from "ente-new/photos/services/ml";
import type { SimilarImagesProgress } from "ente-new/photos/services/ml/similar-images";
import { usePhotosAppContext } from "ente-new/photos/types/context";
import { t } from "i18next";
import React, { useEffect, useMemo, useRef, useState } from "react";
import Autosizer from "react-virtualized-auto-sizer";
import { VariableSizeList, type ListChildComponentProps } from "react-window";
import type { GallerySectionProps } from "../types";

const tiers = ["close", "similar", "related"] as const;
const tierLabel = (tier: SimilarImagesTier) => {
    switch (tier) {
        case "close":
            return t("similar_images_close");
        case "similar":
            return t("similar_images_similar");
        case "related":
            return t("similar_images_related");
    }
};

type ScanState =
    | { status: "loading"; progress?: SimilarImagesProgress }
    | { status: "failed" }
    | {
          status: "complete";
          result: SimilarImagesResult;
          revision: object;
          userID: number | undefined;
      };

export const SimilarImagesView: React.FC<
    Pick<GallerySectionProps, "library">
> = ({ library }) => {
    const { dismissCleanupView } = usePhotosNavigation();
    const { setIsFileViewerOpen } = usePhotosAppContext();
    const mlStatus = useMLStatusSnapshot();
    const enabled = mlStatus !== undefined && mlStatus.phase !== "disabled";
    const [scan, setScan] = useState<ScanState>({ status: "loading" });
    const [request, setRequest] = useState(0);
    const [tier, setTier] = useState<SimilarImagesTier>("close");
    const [sort, setSort] = useState<SimilarImagesSort>("size");
    const [selected, setSelected] = useState<Set<number>>(new Set());
    const [viewer, setViewer] = useState<{
        files: EnteFile[];
        index: number;
    }>();

    // A library pull, changed CLIP coverage or reconciled people invalidates a
    // review. Wait for explicit refresh so a review's selections stay stable.
    const {
        user,
        remotePullRevision,
        searchIndexRevision,
        collectionFiles,
        peopleState,
    } = library;
    const phase = mlStatus?.phase;
    const synced =
        mlStatus?.phase === "disabled" ? undefined : mlStatus?.nSyncedFiles;
    const revision = useMemo(
        () => ({
            userID: user?.id,
            remotePullRevision,
            searchIndexRevision,
            collectionFiles,
            peopleState,
            phase,
            synced,
        }),
        [
            user?.id,
            remotePullRevision,
            searchIndexRevision,
            collectionFiles,
            peopleState,
            phase,
            synced,
        ],
    );
    const latestRevision = useRef(revision);
    useEffect(() => {
        latestRevision.current = revision;
    }, [revision]);

    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        const started = latestRevision.current;
        let finished = false;
        setScan({ status: "loading" });
        setSelected(new Set());
        void findSimilarImages((progress) => {
            if (!controller.signal.aborted && !finished)
                setScan({ status: "loading", progress });
        }, controller.signal)
            .then((result) => {
                finished = true;
                if (controller.signal.aborted) return;
                setSelected(suggestedSimilarImageSelection(result.groups));
                setScan({
                    status: "complete",
                    result,
                    revision: started,
                    userID: started.userID,
                });
            })
            .catch((error: unknown) => {
                finished = true;
                if (controller.signal.aborted) return;
                log.error("Failed to find similar images", error);
                setScan({ status: "failed" });
            });
        return () => controller.abort();
    }, [enabled, request, user?.id]);

    const reviewableIDs = useMemo(() => {
        const trashIDs = new Set(library.trashItems.map(({ file }) => file.id));
        return new Set(
            collectionFiles
                .filter(
                    (file) =>
                        file.ownerID === user?.id &&
                        !library.hiddenFileIDs.has(file.id) &&
                        !library.tempHiddenFileIDs.has(file.id) &&
                        !library.tempDeletedFileIDs.has(file.id) &&
                        !trashIDs.has(file.id),
                )
                .map(({ id }) => id),
        );
    }, [
        collectionFiles,
        user?.id,
        library.hiddenFileIDs,
        library.tempHiddenFileIDs,
        library.tempDeletedFileIDs,
        library.trashItems,
    ]);
    const viewerAllowed =
        enabled && viewer?.files.every(({ id }) => reviewableIDs.has(id));
    useEffect(() => () => setIsFileViewerOpen?.(false), [setIsFileViewerOpen]);
    useEffect(() => {
        if (viewer && !viewerAllowed) {
            setViewer(undefined);
            setIsFileViewerOpen?.(false);
        }
    }, [viewer, viewerAllowed, setIsFileViewerOpen]);

    const result =
        scan.status === "complete" && scan.userID === user?.id
            ? scan.result
            : undefined;
    const stale =
        scan.status === "complete" &&
        (scan.result.stale || scan.revision !== revision);
    const groups = useMemo(
        () =>
            sortSimilarImageGroups(
                result?.groups.filter(
                    (group) =>
                        group.tier === tier &&
                        group.items.every(({ file }) =>
                            reviewableIDs.has(file.id),
                        ),
                ) ?? [],
                sort,
            ),
        [result, tier, sort, reviewableIDs],
    );
    const summary = similarImageSelectionSummary(groups, selected);
    const refresh = () => setRequest((value) => value + 1);
    const openViewer = (group: SimilarImageGroup, fileID: number) => {
        const files = group.items.map(({ file }) => file);
        setViewer({ files, index: files.findIndex(({ id }) => id === fileID) });
        setIsFileViewerOpen?.(true);
    };
    const closeViewer = () => {
        setViewer(undefined);
        setIsFileViewerOpen?.(false);
    };
    const selectSuggested = () =>
        setSelected((previous) => {
            const next = new Set(previous);
            for (const { items } of groups)
                for (const { file } of items) next.delete(file.id);
            for (const id of suggestedSimilarImageSelection(groups))
                next.add(id);
            return next;
        });
    const deselect = () =>
        setSelected((previous) => {
            const next = new Set(previous);
            for (const { items } of groups)
                for (const { file } of items) next.delete(file.id);
            return next;
        });

    return (
        <Stack
            sx={{
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                px: { xs: 2, md: "36px" },
                pb: 2,
                gap: 2,
            }}
        >
            <Stack
                direction="row"
                sx={{
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 1,
                }}
            >
                <Stack direction="row" sx={{ gap: 1, alignItems: "center" }}>
                    <SectionBackButton onClick={dismissCleanupView} />
                    <Typography
                        component="h1"
                        sx={{
                            fontFamily: '"Outfit Variable", sans-serif',
                            fontSize: 24,
                            fontWeight: 600,
                        }}
                    >
                        {t("similar_images_title")}
                    </Typography>
                </Stack>
                {enabled && (
                    <Button
                        onClick={refresh}
                        disabled={scan.status === "loading"}
                    >
                        {t("refresh")}
                    </Button>
                )}
            </Stack>
            {mlStatus === undefined ? (
                <CenteredFill>
                    <ActivityIndicator />
                </CenteredFill>
            ) : !enabled ? (
                <EnableSimilarImages />
            ) : scan.status === "loading" ||
              (scan.status === "complete" && !result) ? (
                <CenteredFill>
                    <Stack
                        sx={{
                            width: "min(360px, 90%)",
                            gap: 2,
                            alignItems: "center",
                        }}
                    >
                        <ActivityIndicator />
                        <Typography>
                            {scan.status === "loading" &&
                            scan.progress?.phase === "grouping"
                                ? t("similar_images_grouping")
                                : t("similar_images_scanning")}
                        </Typography>
                        {scan.status === "loading" && scan.progress && (
                            <>
                                <LinearProgress
                                    sx={{ width: "100%" }}
                                    variant={
                                        scan.progress.phase === "reading"
                                            ? "determinate"
                                            : "indeterminate"
                                    }
                                    value={
                                        scan.progress.total
                                            ? (scan.progress.processed /
                                                  scan.progress.total) *
                                              100
                                            : 0
                                    }
                                />
                                <Typography
                                    variant="small"
                                    sx={{ color: "text.muted" }}
                                >
                                    {t("similar_images_coverage", {
                                        checked: scan.progress.checked,
                                        total: scan.progress.total,
                                    })}
                                </Typography>
                            </>
                        )}
                    </Stack>
                </CenteredFill>
            ) : scan.status === "failed" ? (
                <CenteredFill>
                    <Stack sx={{ gap: 2, alignItems: "center" }}>
                        <Typography>{t("similar_images_failed")}</Typography>
                        <Button onClick={refresh}>{t("retry")}</Button>
                    </Stack>
                </CenteredFill>
            ) : (
                <>
                    <Stack sx={{ gap: 0.5 }}>
                        <Typography sx={{ color: "text.muted" }}>
                            {t("similar_images_coverage", {
                                checked: result!.checked,
                                total: result!.eligible,
                            })}
                        </Typography>
                        {result!.checked < result!.eligible && (
                            <Typography
                                variant="small"
                                sx={{ color: "text.muted" }}
                            >
                                {t("similar_images_missing", {
                                    count: result!.eligible - result!.checked,
                                })}
                            </Typography>
                        )}
                    </Stack>
                    {stale && (
                        <Alert
                            severity="info"
                            action={
                                <Button onClick={refresh}>
                                    {t("refresh")}
                                </Button>
                            }
                        >
                            {t("similar_images_stale")}
                        </Alert>
                    )}
                    <Stack
                        direction={{ xs: "column", sm: "row" }}
                        sx={{
                            alignItems: { sm: "center" },
                            justifyContent: "space-between",
                            gap: 1,
                        }}
                    >
                        <Tabs
                            value={tier}
                            onChange={(_, value: SimilarImagesTier) =>
                                setTier(value)
                            }
                            aria-label={t("similar_images_title")}
                        >
                            {tiers.map((value) => (
                                <Tab
                                    key={value}
                                    value={value}
                                    label={`${tierLabel(value)} (${result!.groups.filter((group) => group.tier === value).length})`}
                                />
                            ))}
                        </Tabs>
                        <TextField
                            select
                            size="small"
                            label={t("sort_by")}
                            value={sort}
                            onChange={(event) =>
                                setSort(event.target.value as SimilarImagesSort)
                            }
                            sx={{ minWidth: 155 }}
                        >
                            <MenuItem value="size">
                                {t("similar_images_sort_size")}
                            </MenuItem>
                            <MenuItem value="newest">
                                {t("similar_images_sort_newest")}
                            </MenuItem>
                            <MenuItem value="count">
                                {t("similar_images_sort_count")}
                            </MenuItem>
                        </TextField>
                    </Stack>
                    {groups.length === 0 ? (
                        <CenteredFill>
                            <Typography sx={{ color: "text.muted" }}>
                                {result!.checked === 0 && result!.eligible > 0
                                    ? t("similar_images_no_indexes")
                                    : t("similar_images_no_groups")}
                            </Typography>
                        </CenteredFill>
                    ) : (
                        <Box sx={{ flex: 1, minHeight: 0 }}>
                            <Autosizer>
                                {({ width, height }) => (
                                    <GroupList
                                        {...{
                                            width,
                                            height,
                                            groups,
                                            selected,
                                            stale,
                                        }}
                                        onOpen={openViewer}
                                        onToggle={(group, id) =>
                                            setSelected((previous) =>
                                                toggleSimilarImageSelection(
                                                    previous,
                                                    group,
                                                    id,
                                                ),
                                            )
                                        }
                                    />
                                )}
                            </Autosizer>
                        </Box>
                    )}
                    <Stack
                        direction={{ xs: "column", sm: "row" }}
                        sx={{
                            alignItems: { sm: "center" },
                            justifyContent: "space-between",
                            gap: 1,
                            flexShrink: 0,
                        }}
                    >
                        <Stack sx={{ gap: 0.5 }}>
                            <Typography>
                                {t("similar_images_selection", {
                                    count: summary.count,
                                    size: formattedByteSize(summary.size),
                                })}
                            </Typography>
                            <Typography
                                variant="small"
                                sx={{ color: "text.muted" }}
                            >
                                {t("similar_images_review_only")}
                            </Typography>
                        </Stack>
                        <Stack direction="row" sx={{ gap: 1 }}>
                            <Button
                                disabled={stale || !groups.length}
                                onClick={selectSuggested}
                            >
                                {t("similar_images_select_suggested")}
                            </Button>
                            <Button
                                disabled={stale || !summary.count}
                                onClick={deselect}
                            >
                                {t("deselect_all")}
                            </Button>
                        </Stack>
                    </Stack>
                </>
            )}
            {viewer && viewerAllowed && (
                <FileViewer
                    open
                    onClose={closeViewer}
                    files={viewer.files}
                    initialIndex={viewer.index}
                    onVisualFeedback={() => {
                        /* Review-only. */
                    }}
                />
            )}
        </Stack>
    );
};

const EnableSimilarImages: React.FC = () => {
    const { onGenericError } = useBaseContext();
    const [showConsent, setShowConsent] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const onConsent = async () => {
        setSubmitting(true);
        try {
            await enableML();
        } catch (error) {
            onGenericError(error);
        } finally {
            setSubmitting(false);
        }
    };
    return (
        <CenteredFill>
            <Stack sx={{ maxWidth: 440, gap: 2, p: 2 }}>
                {showConsent ? (
                    <FaceConsent
                        onConsent={() => void onConsent()}
                        onCancel={() => setShowConsent(false)}
                        submitting={submitting}
                    />
                ) : (
                    <>
                        <Typography>{t("similar_images_enable_ml")}</Typography>
                        <Button
                            color="accent"
                            onClick={() => setShowConsent(true)}
                        >
                            {t("enable")}
                        </Button>
                    </>
                )}
            </Stack>
        </CenteredFill>
    );
};

interface GroupListData {
    groups: SimilarImageGroup[];
    selected: Set<number>;
    stale: boolean;
    columns: number;
    onOpen: (group: SimilarImageGroup, id: number) => void;
    onToggle: (group: SimilarImageGroup, id: number) => void;
}

const GroupList: React.FC<
    Omit<GroupListData, "columns"> & { width: number; height: number }
> = ({ width, height, ...data }) => {
    const columns = Math.max(1, Math.floor((width - 24 + 10) / 142));
    return (
        <VariableSizeList
            key={`${columns}-${data.groups.map(({ id, items }) => `${id}:${items.length}`).join(",")}`}
            width={width}
            height={height}
            itemCount={data.groups.length}
            itemData={{ ...data, columns }}
            itemSize={(index) =>
                34 +
                Math.ceil(data.groups[index]!.items.length / columns) * 142 +
                10
            }
            itemKey={(index, data: GroupListData) => data.groups[index]!.id}
        >
            {GroupRow}
        </VariableSizeList>
    );
};

const GroupRow: React.FC<ListChildComponentProps<GroupListData>> = ({
    index,
    style,
    data,
}) => {
    const group = data.groups[index]!;
    const retained = group.items.filter(
        ({ file }) => !data.selected.has(file.id),
    ).length;
    return (
        <Stack style={style} sx={{ gap: 1 }}>
            <Stack
                direction="row"
                sx={{ alignItems: "center", gap: 1, height: 24, flexShrink: 0 }}
            >
                <Typography variant="small">
                    {t("similar_images_group_count", {
                        count: group.items.length,
                    })}
                </Typography>
                <Typography variant="small" sx={{ color: "text.muted" }}>
                    {formattedByteSize(group.totalSize)}
                </Typography>
            </Stack>
            <Box
                sx={{
                    display: "grid",
                    gridTemplateColumns: `repeat(${data.columns}, 132px)`,
                    gap: "10px",
                }}
            >
                {group.items.map((item) => (
                    <SimilarImageTile
                        key={item.file.id}
                        item={item}
                        checked={data.selected.has(item.file.id)}
                        disabled={
                            data.stale ||
                            item.trashSourceCollectionID === undefined ||
                            (retained === 1 && !data.selected.has(item.file.id))
                        }
                        onToggle={() => data.onToggle(group, item.file.id)}
                        onOpen={() => data.onOpen(group, item.file.id)}
                    />
                ))}
            </Box>
        </Stack>
    );
};

const PreviewTile = styled(BaseTileButton)({
    width: 132,
    height: 132,
    borderRadius: 4,
});

const SimilarImageTile: React.FC<{
    item: SimilarImageItem;
    checked: boolean;
    disabled: boolean;
    onToggle: () => void;
    onOpen: () => void;
}> = ({ item, checked, disabled, onToggle, onOpen }) => {
    const name = fileFileName(item.file);
    return (
        <Box
            sx={{
                position: "relative",
                width: 132,
                height: 132,
                borderRadius: 1,
                outline: checked ? "2px solid" : undefined,
                outlineColor: "accent.main",
            }}
            title={name}
        >
            <ItemCard
                TileComponent={PreviewTile}
                coverFile={item.file}
                onClick={onOpen}
            >
                <TileBottomTextOverlay sx={{ justifyContent: "flex-start" }}>
                    <Stack sx={{ minWidth: 0, width: "100%" }}>
                        {item.isFavorite && (
                            <Typography variant="small">
                                ★ {t("favorite")}
                            </Typography>
                        )}
                        <Typography variant="small" noWrap>
                            {name}
                        </Typography>
                        <Typography variant="small">
                            {item.size === undefined
                                ? t("similar_images_unknown_size")
                                : formattedByteSize(item.size)}
                        </Typography>
                    </Stack>
                </TileBottomTextOverlay>
            </ItemCard>
            <Checkbox
                checked={checked}
                disabled={disabled}
                onChange={onToggle}
                color="accent"
                size="small"
                slotProps={{
                    input: {
                        "aria-label": t("similar_images_select_file", { name }),
                    },
                }}
                sx={{
                    position: "absolute",
                    top: 3,
                    right: 3,
                    p: 0.5,
                    bgcolor: "rgba(0,0,0,0.55)",
                    color: "white",
                    borderRadius: 1,
                    "&:hover": { bgcolor: "rgba(0,0,0,0.7)" },
                }}
            />
        </Box>
    );
};
