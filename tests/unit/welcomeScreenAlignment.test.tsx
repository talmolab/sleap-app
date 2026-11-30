/**
 * WelcomeScreen layout, onboarding, web visibility, and drag-and-drop tests:
 * - Responsive DOM logo (`icon.png`) above the centered New/Open card over a
 *   pure-CSS backdrop (no baked-in `background.jpg` logo that collides on
 *   short windows).
 * - Bottom hints clutter (`Show labeling hints` / `Help → Labeling Tips`)
 *   removed; guided tutorial CTA starts the walkthrough cleanly.
 * - Bottom-right Environment button hidden on web (`!isTauri`).
 * - Drag-over overlay tracks nested drag depth + `windowDragActive` and smart
 *   browser drops route `.slp` → openFromDrop, video → NewProjectDialog, and
 *   unsupported files → clear toast.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "../bun-test";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { useAppStore } from "@/stores/appStore";
import { useNewProjectSeedStore } from "@/stores/newProjectSeedStore";

const mockOpenProject = vi.fn();
const mockOpenFromDrop = vi.fn();
const mockToast = vi.fn();

vi.mock("@/hooks/useFileIO", () => ({
  useFileIO: () => ({
    openProject: mockOpenProject,
    openFromDrop: mockOpenFromDrop,
    loading: false,
    error: null,
  }),
}));

vi.mock("@/lib/platform", () => ({
  isTauri: false,
  isMac: false,
  modKey: "Ctrl",
  altKey: "Alt",
}));

vi.mock("@/lib/recoverableDrafts", () => ({
  loadRecoverableDrafts: async () => [],
}));

vi.mock("@/lib/notify", () => ({
  toast: Object.assign(mockToast, {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

function resetStore() {
  useAppStore.setState(useAppStore.getInitialState());
  useNewProjectSeedStore.setState({ pendingVideos: [] });
  mockOpenProject.mockReset();
  mockOpenFromDrop.mockReset();
  mockToast.mockReset();
}

describe("WelcomeScreen layout, onboarding, and browser drag-and-drop", () => {
  beforeEach(() => {
    cleanup();
    resetStore();
  });

  afterEach(cleanup);

  it("renders a responsive DOM logo above the centered New/Open card without background.jpg", async () => {
    useAppStore.setState({ hasSeenLabelingHintsPrompt: false });
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const root = screen.getByTestId("welcome-screen");
    expect(root.className).toContain("flex-col");
    expect(root.className).toContain("justify-center");
    expect(root.style.backgroundImage).not.toContain("background.jpg");

    const logo = screen.getByTestId("welcome-logo");
    expect(logo.tagName).toBe("IMG");
    expect(logo.getAttribute("src")).toContain("icon.png");
    expect(logo.className).toContain("clamp(");

    const mainCard = screen.getByTestId("welcome-main-card");
    expect(mainCard).toBeInTheDocument();
    expect(screen.queryByTestId("welcome-hints-prompt")).not.toBeInTheDocument();

    // Logo sits before the main card in DOM order inside the flex column.
    expect(
      logo.compareDocumentPosition(mainCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Main card sits inside the centered vertical column with no sibling toast
    // pushing it sideways.
    const column = mainCard.parentElement!;
    expect(column.className).toContain("flex-col");
    expect(column.className).toContain("items-center");
  });

  it("drops the bottom labeling hints checkbox and Help → Labeling Tips copy", async () => {
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    expect(
      screen.queryByRole("checkbox", { name: /show labeling hints/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/labeling tips/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(/drag & drop a \.slp project or video anywhere/i),
    ).toBeInTheDocument();
  });

  it("hides the Environment corner button completely on web (!isTauri)", async () => {
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    expect(
      screen.queryByRole("button", { name: /Environment/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("welcome-environments-panel"),
    ).not.toBeInTheDocument();
  });

  it("starts the guided tutorial from the WelcomeScreen CTA without toggling labeling hints", async () => {
    useAppStore.setState({
      projectLoaded: false,
      showLabelingHints: false,
      tutorialActive: false,
    });
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const tutorialBtn = screen.getByTestId("welcome-tutorial-button");
    expect(tutorialBtn).toBeEnabled();
    expect(tutorialBtn.textContent).toMatch(/guided tutorial/i);

    await act(async () => {
      fireEvent.click(tutorialBtn);
    });

    expect(useAppStore.getState().tutorialActive).toBe(true);
    expect(useAppStore.getState().showLabelingHints).toBe(false);
    expect(tutorialBtn).toBeDisabled();
  });

  it("shows and clears the drag-over overlay across nested enter/leave events and windowDragActive", async () => {
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const root = screen.getByTestId("welcome-screen");
    expect(screen.queryByTestId("welcome-drop-overlay")).not.toBeInTheDocument();

    // Nested enter (root + child) keeps overlay visible until depth reaches 0.
    fireEvent.dragEnter(root, { dataTransfer: { types: ["Files"] } });
    fireEvent.dragEnter(root, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByTestId("welcome-drop-overlay")).toBeInTheDocument();
    expect(
      screen.getByText(/Drop a \.slp project or video to get started/i),
    ).toBeInTheDocument();

    // Leaving a child decrements depth 2 -> 1 without flickering off.
    fireEvent.dragLeave(root);
    expect(screen.getByTestId("welcome-drop-overlay")).toBeInTheDocument();

    // Second matching leave decrements depth 1 -> 0 and hides the overlay.
    fireEvent.dragLeave(root);
    expect(screen.queryByTestId("welcome-drop-overlay")).not.toBeInTheDocument();

    // Leaving the document/window itself clears immediately even if depth > 1.
    fireEvent.dragEnter(root, { dataTransfer: { types: ["Files"] } });
    fireEvent.dragEnter(root, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByTestId("welcome-drop-overlay")).toBeInTheDocument();
    fireEvent.dragLeave(document.documentElement);
    expect(screen.queryByTestId("welcome-drop-overlay")).not.toBeInTheDocument();

    // Desktop-style windowDragActive also drives the overlay unless NewProjectDialog is open.
    act(() => {
      useAppStore.getState().setWindowDragActive(true);
    });
    expect(screen.getByTestId("welcome-drop-overlay")).toBeInTheDocument();

    act(() => {
      useAppStore.getState().setNewProjectDialogOpen(true);
    });
    expect(screen.queryByTestId("welcome-drop-overlay")).not.toBeInTheDocument();
  });

  it("routes browser drops: .slp opens project, video seeds NewProjectDialog, unsupported shows toast", async () => {
    const { WelcomeScreen } = await import("@/components/layout/WelcomeScreen");
    await act(async () => {
      render(<WelcomeScreen />);
    });

    const root = screen.getByTestId("welcome-screen");

    // 1. Dropping a .slp file opens it directly.
    const slpFile = new File(["slp"], "labels.slp");
    fireEvent.dragEnter(root, { dataTransfer: { types: ["Files"] } });
    fireEvent.drop(root, { dataTransfer: { files: [slpFile], types: ["Files"] } });
    expect(mockOpenFromDrop).toHaveBeenCalledTimes(1);
    expect(mockOpenFromDrop).toHaveBeenCalledWith(slpFile);
    expect(screen.queryByTestId("welcome-drop-overlay")).not.toBeInTheDocument();

    // 2. Dropping a video file seeds newProjectSeedStore and opens NewProjectDialog.
    const mp4File = new File(["vid"], "mice.mp4", { type: "video/mp4" });
    fireEvent.drop(root, { dataTransfer: { files: [mp4File], types: ["Files"] } });
    expect(useAppStore.getState().newProjectDialogOpen).toBe(true);
    expect(useNewProjectSeedStore.getState().pendingVideos).toHaveLength(1);
    expect(useNewProjectSeedStore.getState().pendingVideos[0]?.file.name).toBe("mice.mp4");

    // 3. Dropping an unsupported file shows a clear toast.
    act(() => {
      useAppStore.getState().setNewProjectDialogOpen(false);
    });
    useNewProjectSeedStore.setState({ pendingVideos: [] });
    const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(root, { dataTransfer: { files: [txtFile], types: ["Files"] } });
    expect(useAppStore.getState().newProjectDialogOpen).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      'Can\'t open "notes.txt" — drop a .slp project or a supported video file.',
    );
  });
});
