import { expect, test, vi } from "vitest";
import {
    performSidebarAction,
    sidebarSearchOptionsForString,
} from "../src/services/search/sidebar-search-registry";

const device = vi.hoisted(() => ({ desktop: false }));
vi.mock("ente-base/app", () => ({
    get isDesktop() {
        return device.desktop;
    },
}));
vi.mock("ente-gallery/services/video", () => ({
    isHLSGenerationSupported: false,
}));
vi.mock("ente-new/photos/services/ml", () => ({
    get isMLSupported() {
        return device.desktop;
    },
}));
vi.mock("i18next", () => ({ t: (key: string) => key }));

test("Similar images search shortcut is available on Desktop only", () => {
    const ids = () =>
        sidebarSearchOptionsForString("burst").map(
            ({ suggestion }) => suggestion,
        );
    device.desktop = false;
    expect(ids()).not.toContainEqual(
        expect.objectContaining({ actionID: "freeUpSpace.similarImages" }),
    );
    device.desktop = true;
    expect(ids()).toContainEqual(
        expect.objectContaining({ actionID: "freeUpSpace.similarImages" }),
    );
});

test("the search shortcut navigates through Free up space", async () => {
    const showFreeUpSpace = vi.fn();
    const setPendingFreeUpSpaceAction = vi.fn();
    const context: Parameters<typeof performSidebarAction>[1] = {
        showFreeUpSpace,
        setPendingFreeUpSpaceAction,
        onClose: vi.fn(),
        showAccount: vi.fn(),
        showReferrals: vi.fn(),
        showPreferences: vi.fn(),
        showHelp: vi.fn(),
        onShowExport: vi.fn(),
        onShowPlanSelector: vi.fn(),
        onLogout: vi.fn(),
        onShowWatchFolder: vi.fn(),
        setPendingAccountAction: vi.fn(),
        setPendingPreferencesAction: vi.fn(),
        setPendingHelpAction: vi.fn(),
    };
    await performSidebarAction("freeUpSpace.similarImages", context);
    expect(setPendingFreeUpSpaceAction).toHaveBeenCalledExactlyOnceWith(
        "freeUpSpace.similarImages",
    );
    expect(showFreeUpSpace).toHaveBeenCalledOnce();
});
