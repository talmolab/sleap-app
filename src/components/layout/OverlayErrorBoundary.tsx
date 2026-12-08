/**
 * Keeps an error in a window that floats over the app (Preferences, Search
 * Menus) from blanking the whole app: the window closes and says so.
 */

import { Component, type ReactNode } from "react";
import { reportError } from "@/lib/analytics";
import { toast } from "@/lib/notify";

interface OverlayErrorBoundaryProps {
  /** The window's name, for the message. */
  name: string;
  open: boolean;
  /** Close the window (and leave whatever made it fail). */
  onError: () => void;
  children: ReactNode;
}

export class OverlayErrorBoundary extends Component<OverlayErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error(`[${this.props.name}] The window failed:`, error);
    reportError("render", error?.message, error?.stack);
    this.props.onError();
    toast.error(`${this.props.name} ran into a problem and closed`, { description: error?.message });
  }

  componentDidUpdate(prev: OverlayErrorBoundaryProps) {
    // Opened again: try again.
    if (this.state.failed && this.props.open && !prev.open) this.setState({ failed: false });
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
