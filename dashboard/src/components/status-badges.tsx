import { Badge } from "@/components/ui/badge";

const EVENT_STATUS_STYLES: Record<string, { variant: any; label: string }> = {
  received: { variant: "secondary", label: "Received" },
  processing: { variant: "processing", label: "Processing" },
  processed: { variant: "success", label: "Processed" },
  failed: { variant: "destructive", label: "Failed" },
};

const DELIVERY_STATUS_STYLES: Record<string, { variant: any; label: string }> =
  {
    delivered: { variant: "success", label: "Delivered" },
    failed: { variant: "destructive", label: "Failed" },
    dead_letter: { variant: "destructive", label: "Dead letter" },
  };

export function EventStatusBadge({ status }: { status: string }) {
  const s = EVENT_STATUS_STYLES[status] ?? {
    variant: "outline",
    label: status,
  };
  return <Badge variant={s.variant}>{s.label}</Badge>;
}

export function DeliveryStatusBadge({ status }: { status: string }) {
  const s = DELIVERY_STATUS_STYLES[status] ?? {
    variant: "outline",
    label: status,
  };
  return <Badge variant={s.variant}>{s.label}</Badge>;
}
