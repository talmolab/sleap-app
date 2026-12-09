/**
 * One account on Preferences ▸ Accounts (Weights & Biases, Hugging Face):
 * whether this computer is signed in, where that sign-in comes from, and
 * Sign in / Sign out / Check again. Reads and writes the tool's own
 * credential store (see lib/credentials.ts), so the key is never kept by
 * SLEAP. The key field is a password field and is cleared after use.
 */

import { useEffect, useState } from "react";
import { CheckCircle2, CircleDashed, ExternalLink, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isTauri } from "@/lib/platform";
import { openExternal } from "@/lib/openExternal";
import { CREDENTIAL_SERVICES, describeSignIn } from "@/lib/credentials";
import type { CredentialService } from "@/platform/backend";
import { confirmDialog } from "@/stores/confirmStore";
import { useCredentialsStore } from "@/stores/credentialsStore";
import { toast } from "@/lib/notify";

export function AccountRow({ service }: { service: CredentialService }) {
  const info = CREDENTIAL_SERVICES[service];
  const account = useCredentialsStore((s) => s.accounts[service]);
  const refresh = useCredentialsStore((s) => s.refresh);
  const signIn = useCredentialsStore((s) => s.signIn);
  const signOut = useCredentialsStore((s) => s.signOut);
  const [entering, setEntering] = useState(false);
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Re-read each time the row is shown: `wandb login` or an environment
  // variable can change it outside SLEAP.
  useEffect(() => {
    void refresh(service);
  }, [refresh, service]);

  if (!isTauri) {
    return (
      <p className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
        {info.name} sign-ins live on the computer that runs training. In the browser that's a SLEAP Connect
        worker; signing in to {info.name} from here for a worker isn't available yet.
      </p>
    );
  }

  const { status, busy, verified } = account;
  const fromEnv = status?.source === "env";

  const submit = async () => {
    setError(null);
    const err = await signIn(service, key);
    if (err) {
      setError(err);
      return;
    }
    setKey("");
    setEntering(false);
    toast.success(`Signed in to ${info.name}`);
  };

  const doSignOut = async () => {
    const ok = await confirmDialog({
      title: `Sign out of ${info.name}`,
      message: `Remove the ${info.keyName} from ${status?.location ?? "this computer"}? Training and inference on this computer, and ${info.cliLogin.split(" ")[0]} itself, will stop using it until you sign in again.`,
      confirmLabel: "Sign out",
      destructive: true,
    });
    if (!ok) return;
    const err = await signOut(service);
    if (err) setError(err);
  };

  const icon = busy ? (
    <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
  ) : status?.signedIn && !account.error ? (
    <CheckCircle2 className="h-4 w-4 text-emerald-500" />
  ) : status?.signedIn ? (
    <TriangleAlert className="h-4 w-4 text-amber-500" />
  ) : (
    <CircleDashed className="h-4 w-4 text-muted-foreground" />
  );

  return (
    <div className="space-y-2 rounded-md border border-border/70 px-3 py-2.5 text-xs" data-testid={`account-${service}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-[14rem] flex-1 items-start gap-2">
          <span className="mt-px">{icon}</span>
          <div className="min-w-0">
            <div className="font-medium text-foreground" role="status">
              {status ? describeSignIn(status.signedIn, status.username) : busy ? "Checking…" : "Not checked"}
              {status?.signedIn && verified && <span className="ml-1.5 font-normal text-emerald-600 dark:text-emerald-400">· confirmed with {info.name}</span>}
            </div>
            {status?.signedIn && (
              <div className="text-muted-foreground [overflow-wrap:anywhere]">
                {fromEnv ? `From the ${status.location} environment variable` : `Saved in ${status.location}`}
              </div>
            )}
            {account.error && (
              <div className="text-amber-700 dark:text-amber-300">
                {status?.signedIn ? "Couldn't confirm this sign-in: " : ""}
                {account.error}
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!entering && (
            <Button size="sm" variant={status?.signedIn ? "outline" : "default"} className="h-7 text-xs" disabled={busy} onClick={() => { setEntering(true); setError(null); }}>
              {status?.signedIn ? `Change ${info.keyName}…` : "Sign in…"}
            </Button>
          )}
          {status?.signedIn && !fromEnv && !entering && (
            <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => void doSignOut()}>
              Sign out
            </Button>
          )}
          <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => void refresh(service)}>
            Check again
          </Button>
        </div>
      </div>

      {entering && (
        <form
          className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-2.5 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={`Paste your ${info.keyName}`}
            aria-label={`${info.name} ${info.keyName}`}
            aria-invalid={error ? true : undefined}
            className="h-8 w-64 text-xs"
          />
          <Button type="submit" size="sm" className="h-8 text-xs" disabled={busy || !key.trim()}>
            {busy ? "Checking…" : "Sign in"}
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" onClick={() => { setEntering(false); setKey(""); setError(null); }}>
            Cancel
          </Button>
          <button
            type="button"
            className="inline-flex items-center gap-1 text-primary hover:underline"
            onClick={() => void openExternal(info.keyUrl)}
          >
            Get a {info.keyName} <ExternalLink className="h-3 w-3" />
          </button>
          <p className="basis-full text-muted-foreground">
            {info.name} checks the {info.keyName} first. It's saved where <code>{info.cliLogin}</code> saves it
            {status?.storePath ? ` (${status.storePath})` : ""}, not by SLEAP.
            {fromEnv && ` The ${status?.location} environment variable still takes precedence while it's set.`}
          </p>
          {error && (
            <p role="alert" className="basis-full text-amber-700 dark:text-amber-300">
              Not signed in. {error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
