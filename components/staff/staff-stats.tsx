"use client";

import type { ReactElement } from "react";
import { UserCheck, UserX, Users } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";

/** The three counts above the staff list. */
export function StaffStats({ total, active, inactive }: { total: number; active: number; inactive: number }): ReactElement {
  const card = (icon: ReactElement, label: string, value: number): ReactElement => (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center space-x-2">
          {icon}
          <div>
            <p className="text-sm font-medium">{label}</p>
            <p className="text-2xl font-bold">{value}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
      {card(<Users className="h-5 w-5 text-purple-600" />, "Total Staff", total)}
      {card(<UserCheck className="h-5 w-5 text-green-600" />, "Active", active)}
      {card(<UserX className="h-5 w-5 text-red-600" />, "Inactive", inactive)}
    </div>
  );
}
