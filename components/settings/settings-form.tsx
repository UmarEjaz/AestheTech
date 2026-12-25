"use client";

import { useState, useMemo, type ReactElement } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { BOOKING_MODES, BOOKING_MODE_LABELS, type BookingMode } from "@/lib/constants/booking-modes";
import { Loader2, Building2, Clock, DollarSign, Star, Globe, Check, ChevronsUpDown } from "lucide-react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { SettingsData, updateSettings } from "@/lib/actions/settings";
import { CURRENCIES } from "@/lib/currencies";
import { getTimezoneOptions } from "@/lib/utils/timezone-options";
import { settingsSchema, type SettingsFormData } from "./settings-form-schema";
import { ReceiptSettingsCard } from "./receipt-settings-card";
import { useTimezoneConfirm } from "./use-timezone-confirm";

interface SettingsFormProps {
  settings: SettingsData;
  canManage: boolean;
}

// Generate time options in 30-minute intervals
function generateTimeOptions(): { value: string; label: string }[] {
  const options = [];
  for (let hour = 0; hour < 24; hour++) {
    for (let minute = 0; minute < 60; minute += 30) {
      const h = hour.toString().padStart(2, "0");
      const m = minute.toString().padStart(2, "0");
      const time = `${h}:${m}`;
      const display = new Date(`2000-01-01T${time}`).toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      });
      options.push({ value: time, label: display });
    }
  }
  return options;
}

const timeOptions = generateTimeOptions();

export function SettingsForm({ settings, canManage }: SettingsFormProps): ReactElement {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { confirmTimezone, timezoneDialog, savedToast } = useTimezoneConfirm(); // asks first when a new timezone makes shifts overlap

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    reset,
    formState: { errors, isDirty, defaultValues },
  } = useForm<SettingsFormData>({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- zodResolver's generics don't line up with RHF's Resolver type
    resolver: zodResolver(settingsSchema) as any,
    defaultValues: {
      salonName: settings.salonName,
      salonAddress: settings.salonAddress || "",
      salonPhone: settings.salonPhone || "",
      salonEmail: settings.salonEmail || "",
      timezone: settings.timezone,
      currencyCode: settings.currencyCode,
      taxRate: settings.taxRate,
      taxNumber: settings.taxNumber || "",
      receiptFooter: settings.receiptFooter || "",
      businessHoursStart: settings.businessHoursStart,
      businessHoursEnd: settings.businessHoursEnd,
      appointmentInterval: settings.appointmentInterval,
      defaultBookingMode: settings.defaultBookingMode === "WALK_IN" ? "WALK_IN" : "APPOINTMENT",
      receiptSize: settings.receiptSize,
      loyaltyProgramEnabled: settings.loyaltyProgramEnabled,
      loyaltyPointsPerDollar: settings.loyaltyPointsPerDollar,
      goldThreshold: settings.goldThreshold,
      platinumThreshold: settings.platinumThreshold,
      memberMultiplier: settings.memberMultiplier,
      goldMultiplier: settings.goldMultiplier,
      platinumMultiplier: settings.platinumMultiplier,
      pointsPerDollar: settings.pointsPerDollar,
      birthdayBonusEnabled: settings.birthdayBonusEnabled,
      birthdayBonusPoints: settings.birthdayBonusPoints,
      pointsExpiryEnabled: settings.pointsExpiryEnabled,
      pointsExpiryMonths: settings.pointsExpiryMonths,
      allowPartialPayment: settings.allowPartialPayment,
      allowPayLater: settings.allowPayLater,
    },
  });

  const watchedCurrency = watch("currencyCode");
  const [currencyOpen, setCurrencyOpen] = useState(false);
  const selectedCurrencyInfo = CURRENCIES.find((c) => c.code === watchedCurrency);
  const watchedTimezone = watch("timezone");
  const watchedBusinessHoursStart = watch("businessHoursStart");
  const watchedBusinessHoursEnd = watch("businessHoursEnd");

  const timezoneOptions = useMemo(() => getTimezoneOptions(), []);

  const onSubmit = async (data: SettingsFormData): Promise<void> => {
    if (!canManage) {
      toast.error("You don't have permission to update settings");
      return;
    }

    setIsSubmitting(true);

    try {
      // Validate business hours
      if (data.businessHoursStart >= data.businessHoursEnd) {
        toast.error("Business hours end time must be after start time");
        return; // (finally, below, ends the "saving" state)
      }
      const tzWas = defaultValues?.timezone ?? settings.timezone, tzChanged = data.timezone !== tzWas; if (tzChanged && !(await confirmTimezone(data.timezone))) return; // vs what was last saved

      const result = await updateSettings({
        ...data, timezone: tzChanged ? data.timezone : undefined, // only when changed here: never puts back an older one
        salonAddress: data.salonAddress || null,
        salonPhone: data.salonPhone || null,
        salonEmail: data.salonEmail || null,
        taxNumber: data.taxNumber?.trim() || null,
        receiptFooter: data.receiptFooter?.trim() || null,
      }, settings.id, tzWas); // only to the branch this page was opened on, and over the timezone it was opened with
      if (result.success) {
        savedToast(result.data.shiftClashes);
        reset(data); // what's saved is the new starting point: Save stays off until something else changes
        router.refresh();
      } else {
        toast.error(result.error);
      }
    } catch {
      toast.error("An unexpected error occurred");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate><fieldset disabled={isSubmitting} className="m-0 min-w-0 space-y-6 border-0 p-0">{/* locked while saving, so no edit is lost when it's done */}
      {/* Salon Information */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Building2 className="h-5 w-5" />
            Salon Information
          </CardTitle>
          <CardDescription>
            Basic information about your salon
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="salonName">Salon Name *</Label>
              <Input
                id="salonName"
                {...register("salonName")}
                disabled={!canManage}
              />
              {errors.salonName && (
                <p className="text-sm text-destructive">{errors.salonName.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="salonPhone">Phone</Label>
              <Input
                id="salonPhone"
                {...register("salonPhone")}
                placeholder="+1 (555) 123-4567"
                disabled={!canManage}
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="salonEmail">Email</Label>
            <Input
              id="salonEmail"
              type="email"
              {...register("salonEmail")}
              placeholder="contact@salon.com"
              disabled={!canManage}
            />
            {errors.salonEmail && (
              <p className="text-sm text-destructive">{errors.salonEmail.message}</p>
            )}
          </div>
          <div className="space-y-2">
            <Label htmlFor="salonAddress">Address</Label>
            <Input
              id="salonAddress"
              {...register("salonAddress")}
              placeholder="123 Main St, City, State 12345"
              disabled={!canManage}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="timezone" className="flex items-center gap-1.5">
              <Globe className="h-4 w-4" />
              Timezone
            </Label>
            <Select
              value={watchedTimezone}
              onValueChange={(value) => setValue("timezone", value, { shouldDirty: true })}
              disabled={!canManage || isSubmitting} // a dropdown opens on press, which the locked form doesn't stop
            >
              <SelectTrigger id="timezone">
                <SelectValue placeholder="Select timezone" />
              </SelectTrigger>
              <SelectContent>
                {timezoneOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.timezone && (
              <p className="text-sm text-destructive">{errors.timezone.message}</p>
            )}
            {watchedTimezone !== settings.timezone ? (
              <p className="text-sm text-amber-600 dark:text-amber-500">
                Heads up: changing the timezone will re-display your existing appointments at their
                equivalent local time (the appointments themselves don&apos;t move). New bookings
                use the new timezone.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                All dates and times in the app will be shown in this timezone
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Business Hours */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-5 w-5" />
            Business Hours
          </CardTitle>
          <CardDescription>
            Set your salon&apos;s operating hours. These hours are used for appointment scheduling.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="businessHoursStart">Opening Time *</Label>
              <Select
                value={watchedBusinessHoursStart}
                onValueChange={(value) => setValue("businessHoursStart", value, { shouldDirty: true })}
                disabled={!canManage || isSubmitting} // a dropdown opens on press, which the locked form doesn't stop
              >
                <SelectTrigger id="businessHoursStart">
                  <SelectValue placeholder="Select opening time" />
                </SelectTrigger>
                <SelectContent>
                  {timeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {errors.businessHoursStart && (
                <p className="text-sm text-destructive">{errors.businessHoursStart.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="businessHoursEnd">Closing Time *</Label>
              <Select
                value={watchedBusinessHoursEnd}
                onValueChange={(value) => setValue("businessHoursEnd", value, { shouldDirty: true })}
                disabled={!canManage || isSubmitting} // a dropdown opens on press, which the locked form doesn't stop
              >
                <SelectTrigger id="businessHoursEnd">
                  <SelectValue placeholder="Select closing time" />
                </SelectTrigger>
                <SelectContent>
                  {timeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {errors.businessHoursEnd && (
                <p className="text-sm text-destructive">{errors.businessHoursEnd.message}</p>
              )}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="appointmentInterval">Appointment Interval (minutes)</Label>
            <Select
              value={watch("appointmentInterval").toString()}
              onValueChange={(value) => setValue("appointmentInterval", parseInt(value), { shouldDirty: true })}
              disabled={!canManage || isSubmitting} // a dropdown opens on press, which the locked form doesn't stop
            >
              <SelectTrigger id="appointmentInterval" className="w-full sm:w-[200px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="15">15 minutes</SelectItem>
                <SelectItem value="30">30 minutes</SelectItem>
                <SelectItem value="60">60 minutes</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground">
              Time slots in the booking calendar will be displayed in this interval
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="defaultBookingMode">Default mode for new bookings</Label>
            <Select
              value={watch("defaultBookingMode")}
              onValueChange={(value) =>
                setValue("defaultBookingMode", value as BookingMode, { shouldDirty: true })
              }
              disabled={!canManage || isSubmitting} // a dropdown opens on press, which the locked form doesn't stop
            >
              <SelectTrigger id="defaultBookingMode" className="w-full sm:w-[220px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BOOKING_MODES.map((m) => (
                  <SelectItem key={m} value={m}>{BOOKING_MODE_LABELS[m]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground">
              Which mode the New-booking screen opens in. Walk-in-heavy shops may prefer Walk-in.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Currency & Tax */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <DollarSign className="h-5 w-5" />
            Currency & Tax
          </CardTitle>
          <CardDescription>
            Configure currency and tax settings for invoices
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="currencyCode">Currency</Label>
              <Popover open={currencyOpen} onOpenChange={setCurrencyOpen}>
                <PopoverTrigger asChild>
                  <Button
                    id="currencyCode"
                    variant="outline"
                    role="combobox"
                    aria-expanded={currencyOpen}
                    className="w-full justify-between font-normal"
                    disabled={!canManage}
                  >
                    {selectedCurrencyInfo
                      ? `${selectedCurrencyInfo.code} (${selectedCurrencyInfo.symbol}) — ${selectedCurrencyInfo.name}`
                      : "Select currency"}
                    <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-[350px] p-0">
                  <Command>
                    <CommandInput placeholder="Search currencies..." />
                    <CommandList>
                      <CommandEmpty>No currency found.</CommandEmpty>
                      <CommandGroup>
                        {CURRENCIES.map((c) => (
                          <CommandItem
                            key={c.code}
                            value={`${c.code} ${c.name} ${c.symbol}`}
                            onSelect={() => {
                              setValue("currencyCode", c.code, { shouldDirty: true });
                              setCurrencyOpen(false);
                            }}
                          >
                            <Check className={cn("mr-2 h-4 w-4", watchedCurrency === c.code ? "opacity-100" : "opacity-0")} />
                            {c.code} ({c.symbol}) — {c.name}
                          </CommandItem>
                        ))}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </PopoverContent>
              </Popover>
            </div>
            <div className="space-y-2">
              <Label htmlFor="taxRate">Tax Rate (%)</Label>
              <Input
                id="taxRate"
                type="number"
                step="0.01"
                min="0"
                max="100"
                {...register("taxRate")}
                disabled={!canManage}
              />
              {errors.taxRate && (
                <p className="text-sm text-destructive">{errors.taxRate.message}</p>
              )}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="taxNumber">Tax / VAT / GST number</Label>
            <Input
              id="taxNumber"
              placeholder="e.g. GB123456789"
              {...register("taxNumber")}
              disabled={!canManage}
            />
            <p className="text-sm text-muted-foreground">
              Your business tax registration number. Shown on invoices and receipts — required for a
              valid tax invoice where your salon is tax-registered. Leave blank if not applicable.
            </p>
            {errors.taxNumber && (
              <p className="text-sm text-destructive">{errors.taxNumber.message}</p>
            )}
          </div>
        </CardContent>
      </Card>

      <ReceiptSettingsCard
        canManage={canManage && !isSubmitting} // locked while saving, as the rest of the form
        receiptSize={watch("receiptSize")}
        onReceiptSizeChange={(size) => setValue("receiptSize", size, { shouldDirty: true })}
        footerField={register("receiptFooter")}
        footerError={errors.receiptFooter?.message}
      />

      {/* Loyalty Program */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Star className="h-5 w-5" />
            Loyalty Program
          </CardTitle>
          <CardDescription>
            Configure loyalty points, tier thresholds, benefits, and redemption settings
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Enable/Disable Toggle */}
          <div className="flex items-center justify-between rounded-lg border p-4">
            <div className="space-y-0.5">
              <Label htmlFor="loyaltyProgramEnabled" className="text-base font-medium">
                Enable Loyalty Program
              </Label>
              <p className="text-sm text-muted-foreground">
                Turn on to allow clients to earn and redeem loyalty points
              </p>
            </div>
            <Switch
              id="loyaltyProgramEnabled"
              checked={watch("loyaltyProgramEnabled")}
              onCheckedChange={(checked) => setValue("loyaltyProgramEnabled", checked, { shouldDirty: true })}
              disabled={!canManage}
            />
          </div>

          <div className={!watch("loyaltyProgramEnabled") ? "opacity-50 pointer-events-none" : ""}>
          {/* Points Earning */}
          <div className="space-y-2">
            <Label htmlFor="loyaltyPointsPerDollar">Points per 1 {watchedCurrency}</Label>
            <Input
              id="loyaltyPointsPerDollar"
              type="number"
              min="0"
              max="100"
              {...register("loyaltyPointsPerDollar")}
              disabled={!canManage}
              className="w-full sm:w-[200px]"
            />
            {errors.loyaltyPointsPerDollar && (
              <p className="text-sm text-destructive">{errors.loyaltyPointsPerDollar.message}</p>
            )}
            <p className="text-sm text-muted-foreground">
              Base loyalty points earned for each 1 {watchedCurrency} spent
            </p>
          </div>

          <Separator />

          {/* Tier Thresholds */}
          <div className="space-y-3">
            <Label className="text-base font-semibold">Tier Thresholds</Label>
            <p className="text-sm text-muted-foreground">
              Points required to reach each loyalty tier
            </p>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-2">
                <Label className="text-muted-foreground">Member</Label>
                <Input value="0" disabled className="bg-muted" />
                <p className="text-xs text-muted-foreground">Always starts at 0</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="goldThreshold">Gold</Label>
                <Input
                  id="goldThreshold"
                  type="number"
                  min="1"
                  {...register("goldThreshold")}
                  disabled={!canManage}
                />
                {errors.goldThreshold && (
                  <p className="text-sm text-destructive">{errors.goldThreshold.message}</p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="platinumThreshold">Platinum</Label>
                <Input
                  id="platinumThreshold"
                  type="number"
                  min="2"
                  {...register("platinumThreshold")}
                  disabled={!canManage}
                />
                {errors.platinumThreshold && (
                  <p className="text-sm text-destructive">{errors.platinumThreshold.message}</p>
                )}
              </div>
            </div>
          </div>

          <Separator />

          {/* Tier Benefits (Multipliers) */}
          <div className="space-y-3">
            <Label className="text-base font-semibold">Tier Benefits (Point Multipliers)</Label>
            <p className="text-sm text-muted-foreground">
              Higher-tier members earn bonus points on every purchase. For example, with a 1.5x multiplier, a Gold member earning 100 base points will receive 150 points total.
            </p>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-2">
                <Label htmlFor="memberMultiplier">Member Multiplier</Label>
                <Input
                  id="memberMultiplier"
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="10"
                  {...register("memberMultiplier")}
                  disabled={!canManage}
                />
                {errors.memberMultiplier && (
                  <p className="text-sm text-destructive">{errors.memberMultiplier.message}</p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="goldMultiplier">Gold Multiplier</Label>
                <Input
                  id="goldMultiplier"
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="10"
                  {...register("goldMultiplier")}
                  disabled={!canManage}
                />
                {errors.goldMultiplier && (
                  <p className="text-sm text-destructive">{errors.goldMultiplier.message}</p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="platinumMultiplier">Platinum Multiplier</Label>
                <Input
                  id="platinumMultiplier"
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="10"
                  {...register("platinumMultiplier")}
                  disabled={!canManage}
                />
                {errors.platinumMultiplier && (
                  <p className="text-sm text-destructive">{errors.platinumMultiplier.message}</p>
                )}
              </div>
            </div>
          </div>

          <Separator />

          {/* Redemption Rate */}
          <div className="space-y-2">
            <Label htmlFor="pointsPerDollar">Redemption Rate (points per 1 {watchedCurrency})</Label>
            <Input
              id="pointsPerDollar"
              type="number"
              min="1"
              {...register("pointsPerDollar")}
              disabled={!canManage}
              className="w-full sm:w-[200px]"
            />
            {errors.pointsPerDollar && (
              <p className="text-sm text-destructive">{errors.pointsPerDollar.message}</p>
            )}
            <p className="text-sm text-muted-foreground">
              How many points equal 1 {watchedCurrency} when redeeming at checkout
            </p>
          </div>

          <Separator />

          {/* Birthday Bonus */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label htmlFor="birthdayBonusEnabled" className="text-base font-semibold">
                  Birthday Bonus
                </Label>
                <p className="text-sm text-muted-foreground">
                  Award bonus points when a sale is completed on a client&apos;s birthday
                </p>
              </div>
              <Switch
                id="birthdayBonusEnabled"
                checked={watch("birthdayBonusEnabled")}
                onCheckedChange={(checked) => setValue("birthdayBonusEnabled", checked, { shouldDirty: true })}
                disabled={!canManage}
              />
            </div>
            <div className={!watch("birthdayBonusEnabled") ? "opacity-50 pointer-events-none" : ""}>
              <div className="space-y-2">
                <Label htmlFor="birthdayBonusPoints">Birthday Bonus Points</Label>
                <Input
                  id="birthdayBonusPoints"
                  type="number"
                  min="1"
                  {...register("birthdayBonusPoints")}
                  disabled={!canManage}
                  className="w-full sm:w-[200px]"
                />
                {errors.birthdayBonusPoints && (
                  <p className="text-sm text-destructive">{errors.birthdayBonusPoints.message}</p>
                )}
                <p className="text-sm text-muted-foreground">
                  Points awarded once per year on the client&apos;s birthday
                </p>
              </div>
            </div>
          </div>

          <Separator />

          {/* Points Expiration */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label htmlFor="pointsExpiryEnabled" className="text-base font-semibold">
                  Points Expiration
                </Label>
                <p className="text-sm text-muted-foreground">
                  Points earned after enabling this will expire after the configured period. Not retroactive.
                </p>
              </div>
              <Switch
                id="pointsExpiryEnabled"
                checked={watch("pointsExpiryEnabled")}
                onCheckedChange={(checked) => setValue("pointsExpiryEnabled", checked, { shouldDirty: true })}
                disabled={!canManage}
              />
            </div>
            <div className={!watch("pointsExpiryEnabled") ? "opacity-50 pointer-events-none" : ""}>
              <div className="space-y-2">
                <Label htmlFor="pointsExpiryMonths">Expiry Period (months)</Label>
                <Input
                  id="pointsExpiryMonths"
                  type="number"
                  min="1"
                  max="120"
                  {...register("pointsExpiryMonths")}
                  disabled={!canManage}
                  className="w-full sm:w-[200px]"
                />
                {errors.pointsExpiryMonths && (
                  <p className="text-sm text-destructive">{errors.pointsExpiryMonths.message}</p>
                )}
                <p className="text-sm text-muted-foreground">
                  Number of months before earned points expire
                </p>
              </div>
            </div>
          </div>
          </div>
        </CardContent>
      </Card>

      {/* Payments */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <DollarSign className="h-5 w-5" />
            Payments
          </CardTitle>
          <CardDescription>
            Control whether sales can be left partially or fully unpaid at checkout. Off = strict pay-in-full.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Allow partial payments */}
          <div className="flex items-center justify-between rounded-lg border p-4">
            <div className="space-y-0.5 pr-4">
              <Label htmlFor="allowPartialPayment" className="text-base font-medium">
                Allow partial payments
              </Label>
              <p className="text-sm text-muted-foreground">
                {watch("allowPayLater")
                  ? "Always on while full pay-later is enabled (owing part is a milder case of owing all)."
                  : "Take some money now and invoice the rest with a due date."}
              </p>
            </div>
            <Switch
              id="allowPartialPayment"
              checked={watch("allowPartialPayment") || watch("allowPayLater")}
              onCheckedChange={(checked) => setValue("allowPartialPayment", checked, { shouldDirty: true })}
              disabled={!canManage || watch("allowPayLater")}
            />
          </div>

          {/* Allow full pay-later */}
          <div className="flex items-center justify-between rounded-lg border p-4">
            <div className="space-y-0.5 pr-4">
              <Label htmlFor="allowPayLater" className="text-base font-medium">
                Allow full pay-later (unpaid invoices)
              </Label>
              <p className="text-sm text-muted-foreground">
                Let staff create an invoice with nothing paid yet. Turning this on also allows partial payments.
              </p>
            </div>
            <Switch
              id="allowPayLater"
              checked={watch("allowPayLater")}
              onCheckedChange={(checked) => setValue("allowPayLater", checked, { shouldDirty: true })}
              disabled={!canManage}
            />
          </div>
        </CardContent>
      </Card>

      {/* Submit Button */}
      {canManage && (
        <div className="flex justify-end">
          <Button type="submit" disabled={isSubmitting || !isDirty}>
            {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Save Changes
          </Button>
        </div>
      )}

      {!canManage && (
        <p className="text-sm text-muted-foreground text-center">
          You don&apos;t have permission to edit settings. Contact your administrator to make changes.
        </p>
      )}
      {timezoneDialog}
    </fieldset></form>
  );
}
