# Keyboard Shortcuts

These match [SLEAP](https://docs.sleap.ai)'s defaults, so muscle memory carries
over from the legacy GUI.

++cmd++ is shown for macOS; on Windows and Linux it is ++ctrl++.

**Help ▸ Keyboard Shortcuts…** opens the **Keyboard shortcuts** page of the
Preferences window, which shows these inside the app and lets you change
them; this page lists the defaults.

## Changing shortcuts

In **Preferences ▸ Keyboard shortcuts** (**Help ▸ Keyboard Shortcuts…** opens
it), click an action's key, then press the new key (++esc++ cancels). If another action already uses that key, the app asks
whether to move it; if you say yes, the other action is left without a key.
The ✕ next to a key removes it, and ↺ puts an action back on its default.
Like every preference, a change applies and is saved at once, everywhere: on
the canvas, in the menus (including the macOS menu bar), and in **Help ▸
Search Menus**. ++cmd+z++ in the Preferences window undoes the last change;
undoing a move gives the key back to the action it came from.

- Your shortcuts are saved on this computer with your other preferences.
  **Reset all shortcuts** on that page puts them all back, as does
  **Preferences ▸ Advanced ▸ Reset all preferences**.
- **Export…** saves them as a `shortcuts.yaml` file, and **Import…** loads
  one (it applies at once, and can be undone), for example to use the same keys on another computer. The file uses
  the same format as SLEAP's own `shortcuts.yaml`, so you can import your
  shortcuts from the legacy SLEAP GUI too (there, `Ctrl` means ++cmd++ on
  macOS). Entries you never changed in SLEAP keep this app's keys (for
  example ++t++ for node names and ++shift+m++ for Merge Instance).
- Some keys can't be assigned: Undo/Redo, the text-size keys,
  ++cmd+1++–++cmd+9++ (set track), ++backspace++/++delete++ (delete selected
  nodes) and ++space++ (hold to switch between pan and select; only Play/Pause and the suggestion keys may
  use it).
  Nor can keys the system or browser keep: ++cmd+tab++ and ++cmd+space++ on
  macOS; ++cmd+q++, ++cmd+h++, ++cmd+m++ and ++cmd+w++ in the macOS desktop
  app; and in a browser, its tab and window keys such as ++cmd+w++,
  ++cmd+t++ and ++cmd+n++.
- Shortcuts without ++cmd++/++ctrl++ (a letter, an arrow) do nothing while
  you're typing in a text field.

## File

| Action | Shortcut |
|---|---|
| New project | ++cmd+n++ |
| Open project | ++cmd+o++ |
| Open video (no project) | ++cmd+shift+o++ |
| Save | ++cmd+s++ |
| Save As | ++cmd+shift+s++ |
| Preferences (opens or closes the window) | ++cmd+comma++ |
| Quit | ++cmd+q++ |

## Frame navigation

| Action | Shortcut |
|---|---|
| Play / pause | ++space++ (a quick tap; holding it switches between pan and select) |
| Next / previous frame | ++right++ / ++left++ |
| ± 10 frames | ++cmd+right++ / ++cmd+left++ |
| ± 100 frames | ++cmd+shift+right++ / ++cmd+shift+left++, or SLEAP's ++cmd+alt+right++ / ++cmd+alt+left++ (desktop app only on macOS: browsers there use it to switch tabs) |
| First frame | ++home++ |
| Last frame | ++end++ |
| Go to frame… | ++cmd+j++ |
| Select to frame… | ++cmd+shift+j++ |
| Mark frame | ++cmd+m++ |
| Go to marked frame | ++cmd+shift+m++ |
| Extend the seekbar selection | Hold ++shift++ with any key above that moves the frame (++shift+right++, ++shift+home++, …), as in SLEAP. Where ++shift++ already makes another shortcut (++cmd+shift+right++ is ± 100 frames), that one wins. |

## Labeled-frame navigation

| Action | Shortcut |
|---|---|
| Next / previous labeled frame | ++alt+right++ / ++alt+left++ |
| Next / previous user-labeled frame | ++cmd+u++ / ++cmd+shift+u++ |
| Next / previous suggestion | ++bracket-right++ / ++bracket-left++ |
| Next track spawn frame | ++cmd+e++ |
| Last interacted frame | ++cmd+a++ |

## Video navigation

| Action | Shortcut |
|---|---|
| Next video | ++alt+shift+right++ |
| Previous video | ++alt+shift+left++ |

## Selection

| Action | Shortcut |
|---|---|
| Select next instance | ++grave-accent++ |
| Select the 1st–9th instance on the frame | ++1++–++9++. With Label QC results, ++3++ still ignores the flag when the selected instance (or a box) on this frame is flagged. A digit you give to another action goes to that action instead. |
| Select next instance and zoom | ++shift+down++ |
| Select previous instance and zoom | ++shift+up++ |
| Clear selection | ++escape++ |

## Labeling

| Action | Shortcut |
|---|---|
| Add instance | ++cmd+i++ |
| Delete instance | ++cmd+backspace++ |
| Merge instance — fill the selected instance's missing nodes from another user instance on the frame, then remove that one | ++shift+m++ |
| Select every node of the selected instance | ++shift+a++ |
| Accept all predictions on frame | ++cmd+shift+a++ |
| Mark frame as negative | ++n++ |
| Mark frame done for the current target (several skeletons or box categories) | ++d++ |
| Delete predictions in area | ++cmd+k++ |
| Copy instance | ++cmd+c++ |
| Paste instance | ++cmd+v++ |
| Undo | ++cmd+z++ |
| Redo | ++cmd+shift+z++ |

## Tracks

| Action | Shortcut |
|---|---|
| Transpose instance tracks | ++cmd+t++ |
| Turn Propagate Track Labels on / off | ++shift+p++ (SLEAP uses ++p++, which is pan mode here) |
| New track | ++cmd+0++ |
| Set instance track 1–9 | ++cmd+1++ … ++cmd+9++ — creates the track (and any before it) if it doesn't exist yet |
| Delete instance and track | ++cmd+shift+backspace++ |
| Copy instance track | ++cmd+shift+c++ |
| Paste instance track | ++cmd+shift+v++ |

## View

| Action | Shortcut |
|---|---|
| Fit view to instances | ++cmd+equal++ |
| Reset view | ++r++ |
| Toggle pan mode | ++p++ |
| Node placement mode | ++shift+n++ |
| Next / previous node, in node placement mode | ++tab++ / ++shift+tab++ |
| Show / hide instances | ++h++ |
| Show / hide model predictions (Compare Model Predictions; the Review window still shows them) | ++m++ |
| Show / hide node names | ++t++, or SLEAP's ++ctrl+tab++ (the Control key on macOS too; desktop app only: browsers use it to switch tabs) |
| Show / hide track names | ++shift+t++ |
| Show / hide edges | ++cmd+shift+tab++ |
| Flip the node under the pointer between visible and non-visible | ++v++ |
| Set all selected nodes visible, or all non-visible (visible unless more than half already are) | ++v++ with nodes selected |
| Toggle non-visible nodes | ++shift+v++ |
| Increase text size | ++cmd+shift+equal++ |
| Decrease text size | ++cmd+minus++ |

## Canvas gestures

Mouse and trackpad, on the video canvas.

| Gesture | Action |
|---|---|
| Scroll / two-finger swipe | **Zoom**, anchored at the cursor (**Pan** if Preferences ▸ Display ▸ Scroll wheel is set to Pan) |
| ++shift++ + scroll, or scroll sideways | Pan |
| ++ctrl++ + scroll | Zoom, anchored at the cursor |
| Trackpad pinch | Zoom (in Chrome and Edge) |
| Drag on the frame | Pan, in pan mode (the default) |
| Click empty canvas | Clear the selection |
| Middle-button drag | Pan |
| Drag on empty canvas, in select mode (++p++) | Selection box; hold ++shift++ to add to the selection |
| Click a node | Select it |
| ++shift++ + click a node | Mark every node of that instance complete, as in SLEAP |
| ++alt+shift++ + click a node | Add it to the selection, or remove it |
| Double-click a user instance | Add the nodes it's missing, as non-visible nodes to drag into place (as in SLEAP) |
| Drag a selected node | Move all selected nodes together |
| ++alt++ + drag a node | Move the whole instance |
| ++alt++ + drag on empty canvas | Draw a box and zoom to it, as in SLEAP |
| ++alt++ + double-click empty canvas | Reset the zoom |
| Double-click empty canvas | Add an instance centered there (pan and select mode alike) |
| ++alt++ + scroll | Rotate the selected instance |
| Drag a corner of the selected user instance's box | Stretch or shrink the whole instance, anchored at the opposite corner and kept inside the frame (as in SLEAP) |
| Right-click a node | Flip it between visible and non-visible |
| Right-click an instance's body or empty canvas | Context menu: add, copy, paste, delete or merge instances, assign a track, mark the frame negative |
| Double-click a prediction | Accept it as your label |
| ++shift++ + double-click a prediction | Accept it with every node marked complete |
| ++delete++ / ++backspace++ | Delete the selected instance, when all its visible nodes are selected |
| Hold ++space++ + drag | Selection box in pan mode; pan in select mode |
| Double-tap ++space++ | Cycle zoom: free → fit instances → fit frame |
| ++cmd++ / ++ctrl++ + drag on empty canvas, in pan mode | Zoom by dragging |
| ++ctrl++ + drag a user instance | Clone it and drag the copy, in pan and select mode — ++ctrl++ on macOS too |

Scrolling **zooms** by default, toward the pointer; hold ++shift++ (or scroll
sideways) to pan. A mouse wheel and a trackpad two-finger swipe do the same thing
— the app doesn't guess which one you have — so if you pan with two fingers on a
trackpad, set **Preferences ▸ Display ▸ Scroll wheel** to **Pan**: scrolling then
pans and ++ctrl++ + scroll zooms. ++ctrl++ + scroll zooms either way. Here
++ctrl++ means ++ctrl++ on macOS as well (as it does for ++ctrl++ + drag to
clone): ++cmd++ with the scroll wheel does not zoom. A trackpad pinch zooms in
Chrome and Edge.

++space++ does three things. A **tap** plays or pauses — it fires on release,
and is skipped if you held it longer than a moment or dragged while holding it. A **hold**
draws a selection box in pan mode (the default), or pans in select mode. A **double-tap** cycles the zoom modes
(and leaves playback as it was). Next / previous suggestion, which were ++space++ /
++shift+space++ in legacy SLEAP, are ++bracket-right++ / ++bracket-left++ here.

## Models

| Action | Shortcut |
|---|---|
| Training… | ++cmd+l++ |

## Other

| Action | Shortcut |
|---|---|
| Dismiss all notifications | ++cmd+shift+d++ |

!!! tip "Can't find a command?"

    **Help ▸ Search Menus…** searches every menu item by name and runs it — faster
    than remembering which menu something lives under.
