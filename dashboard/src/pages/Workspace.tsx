import { useQuery } from "@tanstack/react-query";
import { Building2, KeyRound, ShieldCheck } from "lucide-react";
import { PageHeader } from "@/components/kit";
import { api } from "@/lib/api";
import { useAuth, useHandleUnauthorized } from "@/hooks/use-auth";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ErrorState, TableSkeleton } from "@/components/states";
import { formatDateTime } from "@/lib/utils";

export function WorkspacePage() {
  const { apiKey } = useAuth();
  const query = useQuery({
    queryKey: ["workspace"],
    queryFn: api.workspace,
  });
  useHandleUnauthorized(query.error);

  if (query.isPending) return <TableSkeleton rows={3} />;
  if (query.isError)
    return (
      <ErrorState
        message={(query.error as Error).message}
        onRetry={() => void query.refetch()}
      />
    );

  const ws = query.data.workspace;
  // The key in use is identified by prefix only; the secret is never rendered.
  const currentPrefix = apiKey?.match(/^(rk_(?:live|dev)_[A-Za-z0-9]+)_/)?.[1];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Workspace"
        description="Your tenant, its API keys and how isolation is enforced."
      />
      <Card>
        <CardHeader className="flex flex-row items-center gap-3 space-y-0">
          <span className="flex size-10 items-center justify-center rounded-lg bg-slate-100">
            <Building2 className="size-5" />
          </span>
          <div>
            <CardTitle className="text-lg">{ws.name}</CardTitle>
            <p className="text-sm text-muted-foreground">
              slug <code>{ws.slug}</code> · created {formatDateTime(ws.created_at)}
            </p>
          </div>
        </CardHeader>
        <CardContent className="flex items-start gap-2 text-sm text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-600" />
          Tenant isolation: every request is resolved to this workspace from
          its API key, and PostgreSQL row-level security enforces that no other
          workspace&apos;s rows can be read or written.
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-4" /> API keys
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            Only the public prefix is shown. Full keys are hashed (HMAC-SHA256)
            and can never be retrieved.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Key</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ws.api_keys.map((k) => (
                <TableRow key={k.id}>
                  <TableCell className="font-medium">
                    {k.name}
                    {k.key_prefix === currentPrefix ? (
                      <Badge variant="processing" className="ml-2">
                        in use
                      </Badge>
                    ) : null}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {k.key_prefix}_••••••••
                  </TableCell>
                  <TableCell>
                    <Badge variant={k.active ? "success" : "destructive"}>
                      {k.active ? "Active" : "Revoked"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-xs">
                    {formatDateTime(k.last_used_at)}
                  </TableCell>
                  <TableCell className="text-xs">
                    {formatDateTime(k.created_at)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
