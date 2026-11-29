import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import type { ServiceTokenCreated } from "@/lib/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  CodeBlock,
  ConfirmAction,
  CopyButton,
  EmptyState,
  PageHeader,
  Panel,
  StatusBadge,
} from "./primitives";

const SCOPES = [
  { id: "games:register", label: "Register games", hint: "Add a game to the manifest." },
  {
    id: "games:config",
    label: "Configure games",
    hint: "Change a game's settings and set its secrets (write-only).",
  },
] as const;

const HEAD_CLASS =
  "h-9 whitespace-nowrap px-3 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground";
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
const KEY = ["admin-service-tokens"];

export function ServiceTokensPage() {
  const queryClient = useQueryClient();
  const tokens = useQuery({ queryKey: KEY, queryFn: () => api.serviceTokens() });
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["games:register", "games:config"]);
  const [days, setDays] = useState("90");
  const [created, setCreated] = useState<ServiceTokenCreated | null>(null);

  const daysNumber = Number(days);
  const valid =
    NAME_PATTERN.test(name) &&
    scopes.length > 0 &&
    Number.isInteger(daysNumber) &&
    daysNumber >= 1 &&
    daysNumber <= 365;

  const create = useMutation({
    mutationFn: () => api.createServiceToken({ name, scopes, expiresInDays: daysNumber }),
    onSuccess: (token) => {
      setCreating(false);
      setCreated(token);
      setName("");
      void queryClient.invalidateQueries({ queryKey: KEY });
    },
    onError: (error) => toast.error(error.message || "Could not create the token"),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeServiceToken(id),
    onSuccess: () => {
      toast.success("Token revoked");
      void queryClient.invalidateQueries({ queryKey: KEY });
    },
    onError: (error) => toast.error(error.message || "Could not revoke the token"),
  });

  if (tokens.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  if (tokens.isError || !tokens.data) {
    return (
      <>
        <PageHeader
          title="Service tokens"
          description="Scoped credentials for scripts and agents."
        />
        <EmptyState
          title="Could not load the service tokens"
          description={tokens.error instanceof Error ? tokens.error.message : "Unknown error"}
          action={<Button onClick={() => void tokens.refetch()}>Retry</Button>}
        />
      </>
    );
  }

  const rows = tokens.data;

  return (
    <>
      <PageHeader
        title="Service tokens"
        description="Non-human credentials limited to registering games and editing a game's settings. Only a hash is stored. A token is shown once, when it is created."
        actions={
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus />
            New token
          </Button>
        }
      />

      <Panel title="Tokens" description="Revoking takes effect at once">
        {rows.length === 0 ? (
          <EmptyState
            title="No service tokens yet"
            description="Create one to let a script or an agent register a game without an operator password."
          />
        ) : (
          <Table className="min-w-[860px]">
            <TableHeader className="bg-muted/20">
              <TableRow>
                <TableHead className={HEAD_CLASS}>Name</TableHead>
                <TableHead className={HEAD_CLASS}>Scopes</TableHead>
                <TableHead className={HEAD_CLASS}>Status</TableHead>
                <TableHead className={HEAD_CLASS}>Created</TableHead>
                <TableHead className={HEAD_CLASS}>Expires</TableHead>
                <TableHead className={HEAD_CLASS}>Last used</TableHead>
                <TableHead className={HEAD_CLASS} />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="px-3 py-2.5 font-mono text-sm">{row.name}</TableCell>
                  <TableCell className="px-3 py-2.5 font-mono text-xs">
                    {row.scopes.join(", ")}
                  </TableCell>
                  <TableCell className="px-3 py-2.5">
                    <StatusBadge
                      value={row.revokedAt ? "revoked" : row.active ? "active" : "expired"}
                      tone={row.active ? "success" : row.revokedAt ? "danger" : "warning"}
                    />
                  </TableCell>
                  <TableCell className="px-3 py-2.5 text-xs">{dateTime(row.createdAt)}</TableCell>
                  <TableCell className="px-3 py-2.5 text-xs">{dateTime(row.expiresAt)}</TableCell>
                  <TableCell className="px-3 py-2.5 text-xs">
                    {row.lastUsedAt ? (
                      <span title={dateTime(row.lastUsedAt)}>{relativeTime(row.lastUsedAt)}</span>
                    ) : (
                      <span className="text-muted-foreground">Never used</span>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 text-right">
                    {row.active ? (
                      <ConfirmAction
                        trigger="Revoke"
                        title={`Revoke ${row.name}?`}
                        description="Anything using this token stops working immediately. This cannot be undone."
                        confirmLabel="Revoke token"
                        onConfirm={() => revoke.mutateAsync(row.id).then(() => undefined)}
                      />
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New service token</DialogTitle>
            <DialogDescription>
              The token is shown once after you create it. Copy it straight to where it is used.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="token-name">Name</Label>
              <Input
                id="token-name"
                value={name}
                placeholder="sort-em-all"
                onChange={(event) => setName(event.target.value.toLowerCase())}
              />
              <p className="text-xs text-muted-foreground">
                Lowercase letters, digits and dashes, 2 to 48 characters.
              </p>
            </div>
            <div className="space-y-2">
              <Label>Scopes</Label>
              {SCOPES.map((scope) => (
                <label key={scope.id} className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={scopes.includes(scope.id)}
                    onChange={(event) =>
                      setScopes((current) =>
                        event.target.checked
                          ? [...current, scope.id]
                          : current.filter((item) => item !== scope.id),
                      )
                    }
                  />
                  <span>
                    <span className="font-mono">{scope.id}</span>
                    <span className="block text-xs text-muted-foreground">{scope.hint}</span>
                  </span>
                </label>
              ))}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="token-days">Expires in (days)</Label>
              <Input
                id="token-days"
                inputMode="numeric"
                value={days}
                onChange={(event) => setDays(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">1 to 365.</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreating(false)}>
              Cancel
            </Button>
            <Button disabled={!valid || create.isPending} onClick={() => create.mutate()}>
              Create token
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={created !== null}
        onOpenChange={(open) => {
          if (!open) setCreated(null);
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Copy the token now</DialogTitle>
            <DialogDescription>
              This is the only time it is shown. Only its hash is stored, so it cannot be recovered
              later. Revoke it and create a new one if it is lost.
            </DialogDescription>
          </DialogHeader>
          <CodeBlock>{created?.token ?? ""}</CodeBlock>
          <DialogFooter>
            {created ? <CopyButton value={created.token} label="Copy token" /> : null}
            <Button onClick={() => setCreated(null)}>I have copied it</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
