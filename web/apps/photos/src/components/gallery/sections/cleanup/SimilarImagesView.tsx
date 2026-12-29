import { usePhotosNavigation } from "@/components/gallery/navigation/PhotosNavigationContext";
import { SectionBackButton } from "@/components/gallery/SectionBackButton";
import { FaceConsent } from "@/components/sidebar/preferences/MLSettings";
import {
    executeSimilarImageRemoval,
    planSimilarImageRemoval,
    type SimilarImageRemovalResult,
} from "@/services/similar-image-removal";
import {
    applicableReviewFilters,
    defaultSimilarImagesFormat,
    filenameDate,
    findSimilarImages,
    formatPhotoTimeSpan,
    isReviewWarning,
    matchesAlbumFilter,
    matchesReviewFilter,
    namedPeopleByFile,
    orderSimilarImageItems,
    recordedPhotoDate,
    resetSimilarImageSelection,
    reviewDetails,
    reviewFilters,
    sameReviewLibrary,
    similarImageSelectionSummary,
    sortSimilarImageGroups,
    suggestedSimilarImageSelection,
    toggleSimilarImageSelection,
    type ReviewFilter,
    type SimilarImageGroup,
    type SimilarImageItem,
    type SimilarImagesKeeper,
    type SimilarImagesResult,
    type SimilarImagesSort,
} from "@/services/similar-images";
import {
    Alert,
    Autocomplete,
    Box,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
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
import i18n, { t } from "i18next";
import React, {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import Autosizer from "react-virtualized-auto-sizer";
import { VariableSizeList, type ListChildComponentProps } from "react-window";
import type { GallerySectionProps } from "../types";

const reviewFilterLabel = (filter: ReviewFilter) => {
    if (filter === "all" || filter === "review" || filter === "unflagged")
        return t(`similar_images_filter_${filter}`);
    if (filter === "conflict") return t("similar_images_trash_dates");
    return t(`similar_images_review_${filter}`);
};

const peopleWarning = (
    missingPeople: NonNullable<SimilarImageGroup["missingPeople"]>,
) =>
    missingPeople
        .map(({ fileName, names }) =>
            t("similar_images_review_people_detail", {
                names: names.join(", "),
                fileName,
            }),
        )
        .join(" · ");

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

type ReviewLibrary = Parameters<typeof sameReviewLibrary>[0];

type ScanState =
    | { status: "loading"; progress?: SimilarImagesProgress }
    | { status: "failed" }
    | {
          status: "complete";
          result: SimilarImagesResult;
          revision: ReviewLibrary;
          synced: number | undefined;
          userID: number | undefined;
      };

export const SimilarImagesView: React.FC<
    Pick<GallerySectionProps, "library" | "operations">
> = ({ library, operations }) => {
    const { showMiniDialog } = useBaseContext();
    const [removal, setRemoval] = useState<SimilarImageRemovalResult>();
    const [removing, setRemoving] = useState(false);
    const { dismissCleanupView } = usePhotosNavigation();
    const { setIsFileViewerOpen } = usePhotosAppContext();
    const mlStatus = useMLStatusSnapshot();
    const enabled = mlStatus !== undefined && mlStatus.phase !== "disabled";
    const [scan, setScan] = useState<ScanState>({ status: "loading" });
    const [request, setRequest] = useState(0);
    const [tier, setTier] = useState<SimilarImagesTier>("close");
    const [sameFilename, setSameFilename] = useState(false);
    const [includedAlbums, setIncludedAlbums] = useState(new Set<number>());
    const [excludedAlbums, setExcludedAlbums] = useState(new Set<number>());
    const [showAlbums, setShowAlbums] = useState(false);
    const [downsizedOnly, setDownsizedOnly] = useState(false);
    const [reviewFilter, setReviewFilter] = useState<ReviewFilter>("all");
    const [onlyWarning, setOnlyWarning] = useState(false);
    const specificWarning = isReviewWarning(reviewFilter);
    const [sort, setSort] = useState<SimilarImagesSort>("size");
    const [format, setFormat] = useState(defaultSimilarImagesFormat);
    const [keeper, setKeeper] = useState<SimilarImagesKeeper>("best");
    const [overrides, setOverrides] = useState(new Map<number, Set<number>>());
    const [viewer, setViewer] = useState<{
        files: EnteFile[];
        index: number;
    }>();

    const { user, collectionFiles, favoriteFileIDs } = library;
    const synced =
        mlStatus?.phase === "disabled" ? undefined : mlStatus?.nSyncedFiles;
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
    const revision = useMemo(
        () => ({
            userID: user?.id,
            collectionFiles,
            reviewableIDs,
            favoriteFileIDs,
        }),
        [user?.id, collectionFiles, reviewableIDs, favoriteFileIDs],
    );
    const latestSynced = useRef(synced);
    useEffect(() => {
        latestSynced.current = synced;
    }, [synced]);
    const latestRevision = useRef(revision);
    useEffect(() => {
        latestRevision.current = revision;
    }, [revision]);

    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        const started = latestRevision.current;
        const startSynced = latestSynced.current;
        let finished = false;
        setScan({ status: "loading" });
        setOverrides(new Map());
        void findSimilarImages(
            (progress) => {
                if (!controller.signal.aborted && !finished)
                    setScan({ status: "loading", progress });
            },
            controller.signal,
            format,
            sameFilename,
            excludedAlbums,
        )
            .then((result) => {
                finished = true;
                if (controller.signal.aborted) return;
                setScan({
                    status: "complete",
                    result,
                    revision: started,
                    synced: startSynced,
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
    }, [enabled, request, user?.id, format, sameFilename, excludedAlbums]);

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
    const libraryChanged = useMemo(
        () =>
            scan.status === "complete" &&
            !sameReviewLibrary(scan.revision, revision),
        [scan, revision],
    );
    const stale =
        libraryChanged || (removal !== undefined && removal !== "success");
    const indexChanged =
        scan.status === "complete" &&
        (scan.result.stale || scan.synced !== synced);
    const namedPeople = useMemo(
        () => namedPeopleByFile(library.peopleState?.people ?? []),
        [library.peopleState],
    );
    const visibleGroups = useMemo(
        () =>
            orderSimilarImageItems(
                result?.groups.filter(
                    (group) =>
                        matchesAlbumFilter(group, includedAlbums) &&
                        group.items.every(({ file }) =>
                            reviewableIDs.has(file.id),
                        ),
                ) ?? [],
                keeper,
                namedPeople,
                downsizedOnly,
            ),
        [
            result,
            reviewableIDs,
            keeper,
            namedPeople,
            downsizedOnly,
            includedAlbums,
        ],
    );
    const groups = useMemo(
        () =>
            sortSimilarImageGroups(
                visibleGroups.filter(
                    (group) =>
                        group.tier === tier &&
                        matchesReviewFilter(group, reviewFilter, onlyWarning),
                ),
                sort,
            ),
        [visibleGroups, tier, sort, reviewFilter, onlyWarning],
    );
    const counts = useMemo(() => {
        const byTier = new Map<SimilarImagesTier, Map<ReviewFilter, number>>();
        for (const level of tiers) byTier.set(level, new Map());
        for (const group of visibleGroups) {
            const counts = byTier.get(group.tier)!;
            for (const filter of applicableReviewFilters(group, onlyWarning))
                counts.set(filter, (counts.get(filter) ?? 0) + 1);
        }
        return byTier;
    }, [visibleGroups, onlyWarning]);
    const groupCount = (level: SimilarImagesTier, filter: ReviewFilter) =>
        t("similar_images_groups", {
            count: counts.get(level)?.get(filter) ?? 0,
        });
    const selected = useMemo(
        () => suggestedSimilarImageSelection(groups, overrides),
        [groups, overrides],
    );
    const summary = similarImageSelectionSummary(groups, selected);
    const syncLibrary = () =>
        operations.onRemotePull({
            strict: true,
            silent: true,
            source: "similar-images",
        });
    const refresh = async () => {
        if (removing) return;
        if (removal && removal !== "success") {
            setRemoving(true);
            try {
                await syncLibrary();
            } catch (error) {
                log.error("Failed to refresh similar images", error);
                setRemoval("sync");
                return;
            } finally {
                setRemoving(false);
            }
        }
        setRemoval(undefined);
        setRequest((value) => value + 1);
    };
    const confirmRemoval = () => {
        if (!user || stale || !selected.size || removing) return;
        let plan;
        try {
            plan = planSimilarImageRemoval(
                user.id,
                groups,
                selected,
                library.collections,
            );
        } catch (error) {
            log.error("Invalid similar image selection", error);
            setRemoval("changed");
            return;
        }
        const shared = plan.sharedAlbums.size > 0;
        const reviews = plan.replacements.map(({ retained, removed }) =>
            reviewDetails([...retained, ...removed], namedPeople, selected),
        );
        const risks = new Set(
            reviews.flatMap((review) => review.reviewReasons),
        );
        const missingPeople = reviews.flatMap((review) => review.missingPeople);
        showMiniDialog({
            kind: "warning",
            nonReplaceable: true,
            title: t("similar_images_trash_title", {
                count: plan.trash.length,
            }),
            message: (
                <Stack sx={{ gap: 1 }}>
                    <Typography>{t("similar_images_trash_message")}</Typography>
                    {plan.replacements.some(
                        (group) => group.retained.length > 1,
                    ) && (
                        <Typography>
                            {t("similar_images_trash_multiple")}
                        </Typography>
                    )}
                    {!!risks.size && (
                        <Typography color="warning.main">
                            {t("similar_images_trash_metadata")}{" "}
                            {[...risks]
                                .map((reason) =>
                                    reason === "conflict"
                                        ? t("similar_images_trash_dates")
                                        : t(`similar_images_review_${reason}`),
                                )
                                .join(" · ")}
                        </Typography>
                    )}
                    {missingPeople.length > 0 && (
                        <Typography
                            color="warning.main"
                            sx={{
                                overflowWrap: "anywhere",
                                maxHeight: 120,
                                overflowY: "auto",
                            }}
                        >
                            {peopleWarning(missingPeople)}
                        </Typography>
                    )}
                    {shared && (
                        <Typography>
                            {t("similar_images_trash_shared")}
                        </Typography>
                    )}
                    {plan.trash.some((file) =>
                        favoriteFileIDs.has(file.id),
                    ) && (
                        <Typography>
                            {t("similar_images_trash_favorite")}
                        </Typography>
                    )}
                </Stack>
            ),
            continue: {
                text: t("move_to_trash"),
                color: "critical",
                action: async () => {
                    setRemoving(true);
                    try {
                        const outcome = await executeSimilarImageRemoval(
                            plan,
                            syncLibrary,
                        );
                        setRemoval(outcome);
                        if (outcome === "success")
                            setRequest((value) => value + 1);
                    } finally {
                        setRemoving(false);
                    }
                },
            },
            cancel: t("cancel"),
        });
    };
    const openViewer = (group: SimilarImageGroup, fileID: number) => {
        const files = group.items.map(({ file }) => file);
        setViewer({ files, index: files.findIndex(({ id }) => id === fileID) });
        setIsFileViewerOpen?.(true);
    };
    // FileViewer recreates PhotoSwipe when onClose changes, losing the Info panel.
    const closeViewer = useCallback(() => {
        setViewer(undefined);
        setIsFileViewerOpen?.(false);
    }, [setIsFileViewerOpen]);

    const toggle = (group: SimilarImageGroup, id: number) => {
        setOverrides((previous) => {
            const next = new Map(previous);
            const current = suggestedSimilarImageSelection([group], previous);
            next.set(group.id, toggleSimilarImageSelection(current, group, id));
            return next;
        });
    };
    const resetSelection = (suggested: boolean) => {
        setOverrides((previous) =>
            resetSimilarImageSelection(
                groups,
                previous,
                suggested ? reviewFilter : undefined,
            ),
        );
    };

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
                        disabled={removing || scan.status === "loading"}
                    >
                        {t("refresh")}
                    </Button>
                )}
            </Stack>
            {removal && (
                <Alert
                    severity={removal === "success" ? "success" : "warning"}
                    onClose={
                        removal === "success"
                            ? () => setRemoval(undefined)
                            : undefined
                    }
                >
                    {t(`similar_images_removal_${removal}`)}
                </Alert>
            )}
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
                    {stale && !removal ? (
                        <Alert severity="info">
                            {t("similar_images_stale")}
                        </Alert>
                    ) : (
                        !stale &&
                        indexChanged && (
                            <Typography
                                variant="small"
                                sx={{ color: "text.muted" }}
                            >
                                {t("similar_images_index_updated")}
                            </Typography>
                        )
                    )}
                    <Stack
                        direction={{ xs: "column", sm: "row" }}
                        sx={{
                            alignItems: { sm: "center" },
                            justifyContent: "space-between",
                            flexWrap: "wrap",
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
                                    label={`${tierLabel(value)} (${groupCount(value, reviewFilter)})`}
                                />
                            ))}
                        </Tabs>
                        <Stack
                            direction="row"
                            sx={{ gap: 1, flexWrap: "wrap" }}
                        >
                            <Button
                                variant="outlined"
                                disabled={removing}
                                onClick={() => setShowAlbums(true)}
                            >
                                {t("filter_albums")}
                                {includedAlbums.size + excludedAlbums.size >
                                    0 &&
                                    ` (${includedAlbums.size + excludedAlbums.size})`}
                            </Button>
                            {showAlbums && (
                                <AlbumFilters
                                    library={library}
                                    included={includedAlbums}
                                    excluded={excludedAlbums}
                                    onClose={() => setShowAlbums(false)}
                                    onApply={(include, exclude) => {
                                        setIncludedAlbums(new Set(include));
                                        if (
                                            exclude.length !==
                                                excludedAlbums.size ||
                                            exclude.some(
                                                (id) => !excludedAlbums.has(id),
                                            )
                                        ) {
                                            setExcludedAlbums(new Set(exclude));
                                            setScan({ status: "loading" });
                                        }
                                        setShowAlbums(false);
                                    }}
                                />
                            )}
                            <TextField
                                select
                                size="small"
                                label={t("similar_images_format")}
                                value={format}
                                onChange={(event) =>
                                    setFormat(event.target.value)
                                }
                                sx={{ minWidth: 160 }}
                            >
                                <MenuItem value="all">
                                    {t("similar_images_all_formats")}
                                </MenuItem>
                                <MenuItem value="same">
                                    {t("similar_images_same_format")}
                                </MenuItem>
                                {result!.formats.map((ext) => (
                                    <MenuItem key={ext} value={"ext:" + ext}>
                                        {ext === "jpg"
                                            ? "JPEG"
                                            : ext.toUpperCase()}
                                    </MenuItem>
                                ))}
                            </TextField>
                            <TextField
                                select
                                size="small"
                                label={t("similar_images_keep_first")}
                                value={keeper}
                                onChange={(event) =>
                                    setKeeper(
                                        event.target
                                            .value as SimilarImagesKeeper,
                                    )
                                }
                                sx={{ minWidth: 180 }}
                            >
                                <MenuItem value="favorite">
                                    {t("similar_images_keep_favorite")}
                                </MenuItem>
                                <MenuItem value="size">
                                    {t("similar_images_keep_size")}
                                </MenuItem>
                                <MenuItem value="best">
                                    {t("similar_images_keep_best")}
                                </MenuItem>
                            </TextField>
                            <TextField
                                select
                                size="small"
                                label={t("sort_by")}
                                value={sort}
                                onChange={(event) =>
                                    setSort(
                                        event.target.value as SimilarImagesSort,
                                    )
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
                        <Stack
                            direction="row"
                            sx={{ gap: 1, flexWrap: "wrap" }}
                        >
                            <FormControlLabel
                                sx={{ m: 0 }}
                                control={
                                    <Checkbox
                                        checked={sameFilename}
                                        onChange={(_, checked) =>
                                            setSameFilename(checked)
                                        }
                                    />
                                }
                                label={t("similar_images_same_filename")}
                            />
                            <FormControlLabel
                                sx={{ m: 0 }}
                                control={
                                    <Checkbox
                                        checked={downsizedOnly}
                                        onChange={(_, checked) => {
                                            setDownsizedOnly(checked);
                                            setOverrides(new Map());
                                        }}
                                    />
                                }
                                label={t("similar_images_downsized_only")}
                            />
                            <FormControlLabel
                                sx={{ m: 0 }}
                                disabled={!specificWarning}
                                control={
                                    <Checkbox
                                        checked={onlyWarning}
                                        onChange={(_, checked) =>
                                            setOnlyWarning(checked)
                                        }
                                    />
                                }
                                label={t("similar_images_only_warning")}
                            />
                            <TextField
                                select
                                size="small"
                                label={t("similar_images_review_status")}
                                value={reviewFilter}
                                onChange={(event) => {
                                    const filter = event.target
                                        .value as ReviewFilter;
                                    setReviewFilter(filter);
                                    if (!isReviewWarning(filter))
                                        setOnlyWarning(false);
                                }}
                                sx={{ minWidth: 245 }}
                            >
                                {reviewFilters.map((value) => (
                                    <MenuItem key={value} value={value}>
                                        {reviewFilterLabel(value)} (
                                        {groupCount(tier, value)})
                                    </MenuItem>
                                ))}
                            </TextField>
                        </Stack>
                    </Stack>
                    {groups.length === 0 ? (
                        <CenteredFill>
                            <Typography sx={{ color: "text.muted" }}>
                                {result!.checked === 0 && result!.eligible > 0
                                    ? t("similar_images_no_indexes")
                                    : sameFilename && !result!.eligible
                                      ? t("similar_images_no_repeat_names")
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
                                        onToggle={toggle}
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
                                    groups: t("similar_images_groups", {
                                        count: summary.groupCount,
                                    }),
                                })}
                            </Typography>
                            <Typography
                                variant="small"
                                sx={{ color: "text.muted" }}
                            >
                                {t(
                                    downsizedOnly
                                        ? "similar_images_downsized_hint"
                                        : "similar_images_removal_hint",
                                )}
                            </Typography>
                        </Stack>
                        <Stack
                            direction="row"
                            sx={{ gap: 1, flexWrap: "wrap" }}
                        >
                            <Button
                                disabled={stale || !groups.length}
                                title={
                                    specificWarning
                                        ? t(
                                              "similar_images_select_suggested_warning",
                                              {
                                                  warning:
                                                      reviewFilterLabel(
                                                          reviewFilter,
                                                      ),
                                              },
                                          )
                                        : undefined
                                }
                                onClick={() => resetSelection(true)}
                            >
                                {t("similar_images_select_suggested")}
                            </Button>
                            <Button
                                disabled={stale || !summary.count}
                                onClick={() => resetSelection(false)}
                            >
                                {t("deselect_all")}
                            </Button>
                            <Button
                                variant="contained"
                                color="critical"
                                disabled={stale || removing || !summary.count}
                                onClick={confirmRemoval}
                            >
                                {t("move_to_trash")}
                            </Button>
                        </Stack>
                    </Stack>
                </>
            )}
            {viewer && viewerAllowed && (
                <FileViewer
                    open
                    pinnedInfo
                    onClose={closeViewer}
                    files={viewer.files}
                    fileCollectionIDs={library.fileNormalCollectionIDs}
                    collectionNameByID={library.collectionNameByID}
                    hiddenCollectionIDs={library.hiddenCollectionIDs}
                    initialIndex={viewer.index}
                    onVisualFeedback={() => {
                        /* Viewer actions are disabled in this view. */
                    }}
                />
            )}
        </Stack>
    );
};

const AlbumFilters: React.FC<{
    library: GallerySectionProps["library"];
    included: ReadonlySet<number>;
    excluded: ReadonlySet<number>;
    onClose: () => void;
    onApply: (included: number[], excluded: number[]) => void;
}> = ({ library, included, excluded, onClose, onApply }) => {
    const [include, setInclude] = useState([...included]);
    const [exclude, setExclude] = useState([...excluded]);
    const name = (id: number) =>
        library.collectionNameByID.get(id) ?? String(id);
    const options = library.collections
        .filter(
            ({ id, type }) =>
                (type === "album" || type === "folder") &&
                !library.hiddenCollectionIDs.has(id),
        )
        .map(({ id }) => id)
        .sort((a, b) => name(a).localeCompare(name(b)));
    return (
        <Dialog open onClose={onClose} fullWidth maxWidth="sm">
            <DialogTitle>{t("filter_albums")}</DialogTitle>
            <DialogContent>
                <Stack sx={{ gap: 2, pt: 1 }}>
                    {[
                        {
                            label: "similar_images_in_albums",
                            hint: "similar_images_in_albums_hint",
                            value: include,
                            change: setInclude,
                        },
                        {
                            label: "similar_images_exclude_albums",
                            hint: "similar_images_exclude_albums_hint",
                            value: exclude,
                            change: setExclude,
                        },
                    ].map(({ label, hint, value, change }) => (
                        <Autocomplete
                            key={label}
                            multiple
                            disableCloseOnSelect
                            options={options}
                            getOptionLabel={name}
                            getOptionKey={(id) => id}
                            value={value}
                            onChange={(_, ids) => change(ids)}
                            renderInput={(params) => (
                                <TextField
                                    {...params}
                                    label={t(label)}
                                    helperText={t(hint)}
                                />
                            )}
                        />
                    ))}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{t("cancel")}</Button>
                <Button onClick={() => onApply(include, exclude)}>
                    {t("done")}
                </Button>
            </DialogActions>
        </Dialog>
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
    const labels = group.reviewReasons
        ?.map((reason) => {
            if (reason === "people" && group.missingPeople?.length)
                return peopleWarning(group.missingPeople);
            if (reason === "offset" && group.missingOffset)
                return t("similar_images_review_missing_offset");
            if (reason === "conflict" && group.dateSpanMs)
                return t("similar_images_review_conflict", {
                    gap: formatPhotoTimeSpan(group.dateSpanMs, i18n.language),
                });
            if (
                reason === "location" &&
                group.locatedCount !== group.items.length
            )
                return t("similar_images_review_location_count", {
                    located: group.locatedCount,
                    total: group.items.length,
                });
            return t(`similar_images_review_${reason}`);
        })
        .join(" · ");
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
                {labels && (
                    <Typography
                        variant="small"
                        color="warning.main"
                        noWrap
                        title={labels}
                    >
                        {labels}
                    </Typography>
                )}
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
                        missingPeople={
                            group.missingPeople?.find(
                                ({ fileID }) => fileID === item.file.id,
                            )?.names
                        }
                        checked={data.selected.has(item.file.id)}
                        disabled={
                            data.stale ||
                            (group.downsizedIDs !== undefined &&
                                !group.downsizedIDs.has(item.file.id)) ||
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
    missingPeople?: string[];
    checked: boolean;
    disabled: boolean;
    onToggle: () => void;
    onOpen: () => void;
}> = ({ item, missingPeople, checked, disabled, onToggle, onOpen }) => {
    const name = fileFileName(item.file);
    const photoDate = recordedPhotoDate(item.file);
    const filenameTime = photoDate ? undefined : filenameDate(item.file);
    // The parser encodes the filename's clock as UTC for comparison. Display
    // those same calendar fields without shifting them to the viewer's zone.
    const namedDate =
        filenameTime === undefined ? undefined : new Date(filenameTime);
    const offset = item.file.pubMagicMetadata?.data.offsetTime;
    const details = [name];
    const { w, h } = item.file.pubMagicMetadata?.data ?? {};
    if (w && h) details.push(`${w} × ${h}`);
    if (photoDate) {
        const zone = offset
            ? `UTC${offset === "Z" ? "+00:00" : offset}`
            : t("similar_images_no_offset");
        details.push(`${photoDate.toLocaleString()} · ${zone}`);
    } else if (namedDate) {
        details.push(
            t("similar_images_filename_date", {
                date: namedDate.toLocaleString(undefined, { timeZone: "UTC" }),
            }),
        );
    }
    if (missingPeople?.length)
        details.push(
            t("similar_images_review_people") +
                " · " +
                missingPeople.join(", "),
        );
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
            title={details.join("\n")}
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
                        {photoDate && (
                            <Typography variant="small" noWrap>
                                {photoDate.toLocaleDateString()}
                                {offset && ` · ${offset}`}
                            </Typography>
                        )}
                        {namedDate && (
                            <Typography variant="small" noWrap>
                                {t("similar_images_filename_date", {
                                    date: namedDate.toLocaleDateString(
                                        undefined,
                                        { timeZone: "UTC" },
                                    ),
                                })}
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
