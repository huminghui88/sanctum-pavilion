/**
 * 可视化排程编辑器（B-24 验收前修订）。
 *
 * 参考 ZCode `AutomationEditView`：普通用户只看到频率下拉 + 时间 / 星期 / 日期
 * 选择器；5 段 cron 收进「自定义 cron（高级）」，只有选中后才显示输入框。
 * 方寸阁额外支持「仅一次」与按锚点起算的「每 N 分钟 / 小时 / 天」。
 */

import { Button } from "@workspace/ui/components/button"
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { Check, ChevronDown, Clock } from "lucide-react"
import { cn } from "cn"

import { PopoverSelect, type PopoverSelectOption } from "@/components/popover-select"
import { Field } from "@/components/settings/knowledge/shared"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import {
  AUTOMATION_INTERVAL_MAX,
  AUTOMATION_INTERVAL_MIN,
  combineLocalDateTime,
  describeSchedule,
  formatClock,
  formatScheduleAt,
  formatWeekday,
  isIntervalRule,
  nextScheduleRunAt,
  scheduleFromCron,
  scheduleToCron,
  toDateInputValue,
  WEEKDAY_ORDER,
  type AutomationIntervalRule,
  type AutomationSchedule,
  type AutomationVisualRule,
} from "@/lib/automation-schedule"

type Frequency =
  | "once"
  | "hourly"
  | "daily"
  | "weekdays"
  | "weekly"
  | "monthly"
  | "interval"
  | "cron"

type IntervalUnit = AutomationIntervalRule["unit"]

const FREQUENCY_OPTIONS: PopoverSelectOption<Frequency>[] = [
  { value: "once", label: "仅一次", desc: "到指定日期时间执行一次后结束" },
  { value: "hourly", label: "每小时", desc: "每小时的第 N 分触发" },
  { value: "daily", label: "每天", desc: "每天固定时间触发" },
  { value: "weekdays", label: "工作日", desc: "周一至周五固定时间" },
  { value: "weekly", label: "每周", desc: "每周选中的星期触发" },
  { value: "monthly", label: "每月", desc: "每月固定日期触发" },
  { value: "interval", label: "自定义间隔", desc: "每 N 分钟 / 小时 / 天" },
  { value: "cron", label: "自定义 cron（高级）", desc: "5 段表达式，仅高级用户" },
]

const INTERVAL_UNIT_OPTIONS: PopoverSelectOption<IntervalUnit>[] = [
  { value: "everyMinutes", label: "分钟" },
  { value: "everyHours", label: "小时" },
  { value: "everyDays", label: "天" },
]

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
const HOURS = Array.from({ length: 24 }, (_, index) => index)
const MINUTES = Array.from({ length: 60 }, (_, index) => index)
const MONTH_DAYS = Array.from({ length: 31 }, (_, index) => index + 1)

const MONTH_DAY_OPTIONS: PopoverSelectOption<string>[] = MONTH_DAYS.map(
  (day) => ({ value: String(day), label: `${day} 日` })
)

function currentTimeMs(): number {
  return Date.now()
}

function frequencyOf(schedule: AutomationSchedule): Frequency {
  if (schedule.kind === "once") {
    return "once"
  }
  if (schedule.kind === "cron") {
    return "cron"
  }
  return isIntervalRule(schedule.rule) ? "interval" : schedule.rule.unit
}

/** 从当前计划提取可视化规则；高级 cron 能识别时也尽量复用其时间 */
function visualRuleOf(
  schedule: AutomationSchedule
): AutomationVisualRule | null {
  if (schedule.kind === "visual") {
    return schedule.rule
  }
  if (schedule.kind === "cron") {
    const parsed = scheduleFromCron(schedule.expression)
    return parsed.kind === "visual" ? parsed.rule : null
  }
  return null
}

function timeOf(schedule: AutomationSchedule): { hour: number; minute: number } {
  const rule = visualRuleOf(schedule)
  if (rule) {
    if (rule.unit === "hourly" || rule.unit === "everyMinutes") {
      return { hour: 9, minute: rule.unit === "hourly" ? rule.minute : 0 }
    }
    if (rule.unit === "everyHours") {
      return { hour: 9, minute: rule.minute }
    }
    return { hour: rule.hour, minute: rule.minute }
  }
  if (schedule.kind === "once") {
    const date = new Date(schedule.at)
    return { hour: date.getHours(), minute: date.getMinutes() }
  }
  return { hour: 9, minute: 0 }
}

function onceAt(hour: number, minute: number, now: number): number {
  const base = new Date(now)
  return new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + 1,
    hour,
    minute,
    0,
    0
  ).getTime()
}

/** 切换频率时保留时间 / 星期 / 日期等可用信息，避免每次从零设置 */
function switchFrequency(
  next: Frequency,
  current: AutomationSchedule,
  now: number
): AutomationSchedule {
  const rule = visualRuleOf(current)
  const { hour, minute } = timeOf(current)
  switch (next) {
    case "once":
      return current.kind === "once"
        ? current
        : { kind: "once", at: onceAt(hour, minute, now) }
    case "hourly":
      return { kind: "visual", rule: { unit: "hourly", minute } }
    case "daily":
      return { kind: "visual", rule: { unit: "daily", hour, minute } }
    case "weekdays":
      return { kind: "visual", rule: { unit: "weekdays", hour, minute } }
    case "weekly":
      return {
        kind: "visual",
        rule: {
          unit: "weekly",
          weekdays:
            rule?.unit === "weekly"
              ? rule.weekdays
              : rule?.unit === "weekdays"
                ? [1, 2, 3, 4, 5]
                : [1],
          hour,
          minute,
        },
      }
    case "monthly":
      return {
        kind: "visual",
        rule: {
          unit: "monthly",
          day: rule?.unit === "monthly" ? rule.day : 1,
          hour,
          minute,
        },
      }
    case "interval":
      return current.kind === "visual" && isIntervalRule(current.rule)
        ? current
        : {
            kind: "visual",
            rule: {
              unit: "everyDays",
              every: 1,
              hour,
              minute,
              anchorAt: now,
            },
          }
    case "cron":
      return current.kind === "cron"
        ? current
        : {
            kind: "cron",
            expression: scheduleToCron(current) ?? `${minute} ${hour} * * *`,
          }
  }
}

export function ScheduleEditor({
  value,
  onChange,
  now,
  error,
}: {
  value: AutomationSchedule
  onChange: (value: AutomationSchedule) => void
  /** 对话框打开时的当前时刻：预览与表单校验使用同一基准 */
  now: number
  error: string | null
}) {
  const frequency = frequencyOf(value)
  const rule = visualRuleOf(value)
  const fixedRule = rule && !isIntervalRule(rule) ? rule : null
  const intervalRule = rule && isIntervalRule(rule) ? rule : null
  const { hour, minute } = timeOf(value)

  const next = useMemo(
    () => (error ? null : nextScheduleRunAt(value, now)),
    [error, now, value]
  )

  const change = (schedule: AutomationSchedule) => {
    onChange(schedule)
  }

  const changeTime = (nextHour: number, nextMinute: number) => {
    if (value.kind === "once") {
      const at = combineLocalDateTime(
        toDateInputValue(value.at),
        nextHour,
        nextMinute
      )
      if (at !== null) {
        change({ kind: "once", at })
      }
      return
    }
    if (intervalRule) {
      if (intervalRule.unit === "everyHours") {
        change({
          kind: "visual",
          rule: { ...intervalRule, minute: nextMinute },
        })
      } else if (intervalRule.unit === "everyDays") {
        change({
          kind: "visual",
          rule: {
            ...intervalRule,
            hour: nextHour,
            minute: nextMinute,
          },
        })
      }
      return
    }
    if (!fixedRule) {
      return
    }
    if (fixedRule.unit === "hourly") {
      change({ kind: "visual", rule: { ...fixedRule, minute: nextMinute } })
      return
    }
    change({
      kind: "visual",
      rule: { ...fixedRule, hour: nextHour, minute: nextMinute },
    })
  }

  const changeIntervalUnit = (unit: IntervalUnit) => {
    if (intervalRule?.unit === unit) {
      return
    }
    const every = intervalRule?.every ?? 1
    const anchorAt = currentTimeMs()
    if (unit === "everyMinutes") {
      change({
        kind: "visual",
        rule: { unit, every, anchorAt },
      })
    } else if (unit === "everyHours") {
      change({
        kind: "visual",
        rule: { unit, every, minute, anchorAt },
      })
    } else {
      change({
        kind: "visual",
        rule: { unit, every, hour, minute, anchorAt },
      })
    }
  }

  return (
    <div className="flex flex-col gap-3.5">
      <Field
        label="频率"
        desc={
          frequency === "cron"
            ? "普通任务请选择可视化频率；cron 仅用于特殊表达式。"
            : undefined
        }
      >
        <PopoverSelect
          value={frequency}
          options={FREQUENCY_OPTIONS}
          onChange={(nextFrequency) =>
            change(switchFrequency(nextFrequency, value, now))
          }
          className="w-64"
          triggerClassName="w-full"
        />
      </Field>

      {frequency === "once" && value.kind === "once" ? (
        <FieldRow
          label="执行时间"
          desc="按本地时区；到点只执行一次，无论成功失败都会结束。"
        >
          <div className="flex gap-2">
            <Input
              type="date"
              value={toDateInputValue(value.at)}
              onChange={(event) => {
                const at = combineLocalDateTime(
                  event.target.value,
                  hour,
                  minute
                )
                if (at !== null) {
                  change({ kind: "once", at })
                }
              }}
              className="min-w-0 flex-1"
            />
            <TimeOfDayPicker
              hour={hour}
              minute={minute}
              onChange={changeTime}
              triggerClassName="w-[7.5rem] shrink-0"
            />
          </div>
        </FieldRow>
      ) : null}

      {frequency === "hourly" && fixedRule ? (
        <Field label="分钟" desc="每小时的第几分钟触发。">
          <MinutePicker
            minute={fixedRule.unit === "hourly" ? fixedRule.minute : minute}
            onChange={(nextMinute) => changeTime(hour, nextMinute)}
            triggerClassName="w-[7.5rem]"
          />
        </Field>
      ) : null}

      {frequency === "daily" || frequency === "weekdays" ? (
        <Field
          label="时间"
          desc={
            frequency === "weekdays"
              ? "周一至周五触发，周末不执行。"
              : "每天固定时间触发。"
          }
        >
          <TimeOfDayPicker
            hour={hour}
            minute={minute}
            onChange={changeTime}
            triggerClassName="w-full"
          />
        </Field>
      ) : null}

      {frequency === "weekly" && fixedRule?.unit === "weekly" ? (
        <>
          <FieldRow label="星期" desc="可多选；至少保留一天。">
            <WeekdayPicker
              weekdays={fixedRule.weekdays}
              onChange={(weekdays) =>
                change({
                  kind: "visual",
                  rule: { ...fixedRule, weekdays },
                })
              }
            />
          </FieldRow>
          <Field label="时间">
            <TimeOfDayPicker
              hour={hour}
              minute={minute}
              onChange={changeTime}
              triggerClassName="w-full"
            />
          </Field>
        </>
      ) : null}

      {frequency === "monthly" && fixedRule?.unit === "monthly" ? (
        <>
          <FieldRow
            label="日期"
            desc="短月没有该日期时会自动跳过，例如 2 月 31 日不执行。"
          >
            <PopoverSelect
              value={String(fixedRule.day)}
              options={MONTH_DAY_OPTIONS}
              onChange={(day) =>
                change({
                  kind: "visual",
                  rule: { ...fixedRule, day: Number(day) },
                })
              }
              className="w-40"
              triggerClassName="w-full"
            />
          </FieldRow>
          <Field label="时间">
            <TimeOfDayPicker
              hour={hour}
              minute={minute}
              onChange={changeTime}
              triggerClassName="w-full"
            />
          </Field>
        </>
      ) : null}

      {frequency === "interval" && intervalRule ? (
        <>
          <FieldRow
            label="间隔"
            desc="从保存时刻起算；修改间隔数量或单位会重新起算。"
          >
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-body-sm text-muted-foreground">每</span>
              <IntervalCountInput
                key={intervalRule.unit}
                value={intervalRule.every}
                onChange={(every) =>
                  change({
                    kind: "visual",
                    rule: { ...intervalRule, every },
                  })
                }
              />
              <PopoverSelect
                value={intervalRule.unit}
                options={INTERVAL_UNIT_OPTIONS}
                onChange={changeIntervalUnit}
                className="w-32"
                triggerClassName="w-[7.5rem]"
              />
            </div>
          </FieldRow>
          {intervalRule.unit === "everyHours" ? (
            <Field label="第几分钟" desc="在每个间隔小时的这一分钟触发。">
              <MinutePicker
                minute={intervalRule.minute}
                onChange={(nextMinute) => changeTime(hour, nextMinute)}
                triggerClassName="w-[7.5rem]"
              />
            </Field>
          ) : null}
          {intervalRule.unit === "everyDays" ? (
            <Field label="时间">
              <TimeOfDayPicker
                hour={intervalRule.hour}
                minute={intervalRule.minute}
                onChange={changeTime}
                triggerClassName="w-full"
              />
            </Field>
          ) : null}
        </>
      ) : null}

      {frequency === "cron" && value.kind === "cron" ? (
        <Field
          label="cron 表达式"
          desc="5 段：分 时 日 月 周，按本地时区解释。"
        >
          <Input
            value={value.expression}
            onChange={(event) =>
              change({ kind: "cron", expression: event.target.value })
            }
            placeholder="0 9 * * *"
            spellCheck={false}
            className="font-mono"
          />
        </Field>
      ) : null}

      <div className="rounded-lg border border-border bg-muted px-3 py-2.5">
        <p className="text-body-sm font-medium text-foreground">
          {describeSchedule(value)}
        </p>
        {error ? (
          <p className="mt-1 text-caption text-status-danger">{error}</p>
        ) : next !== null ? (
          <p className="mt-1 text-caption text-subtle-foreground">
            下次运行：{formatScheduleAt(next)}（{formatWeekday(next)}）
          </p>
        ) : (
          <p className="mt-1 text-caption text-subtle-foreground">
            当前没有可触发的下一次运行；启用后仍按计划重新计算。
          </p>
        )}
      </div>
    </div>
  )
}

/** 组合控件用的字段块（不能用一个 label 包裹多个按钮 / 输入） */
function FieldRow({
  label,
  desc,
  children,
}: {
  label: string
  desc?: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-body-sm font-semibold text-muted-foreground">{label}</span>
      {children}
      {desc ? (
        <p className="text-caption leading-relaxed text-subtle-foreground">{desc}</p>
      ) : null}
    </div>
  )
}

function IntervalCountInput({
  value,
  onChange,
}: {
  value: number
  onChange: (value: number) => void
}) {
  const [text, setText] = useState(String(value))

  const parsed = /^\d+$/.test(text) ? Number(text) : NaN
  const invalid =
    !Number.isInteger(parsed) ||
    parsed < AUTOMATION_INTERVAL_MIN ||
    parsed > AUTOMATION_INTERVAL_MAX

  return (
    <div className="flex flex-col gap-1">
      <Input
        inputMode="numeric"
        value={text}
        aria-label="间隔数量"
        onChange={(event) => {
          const raw = event.target.value
          setText(raw)
          if (!/^\d+$/.test(raw)) {
            return
          }
          const next = Number(raw)
          if (next >= AUTOMATION_INTERVAL_MIN && next <= AUTOMATION_INTERVAL_MAX) {
            onChange(next)
          }
        }}
        onBlur={() => setText(String(value))}
        className="w-20 text-center tabular-nums"
      />
      {invalid ? (
        <p className="text-caption text-status-danger">
          {AUTOMATION_INTERVAL_MIN}–{AUTOMATION_INTERVAL_MAX}
        </p>
      ) : null}
    </div>
  )
}

function TimeOfDayPicker({
  hour,
  minute,
  onChange,
  triggerClassName,
}: {
  hour: number
  minute: number
  onChange: (hour: number, minute: number) => void
  triggerClassName?: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        className={cn(
          "field-surface focus-glow flex h-9 cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-body-sm text-foreground outline-hidden",
          triggerClassName
        )}
        aria-label={`选择时间，当前 ${formatClock(hour, minute)}`}
      >
        <span className="flex items-center gap-1.5 tabular-nums">
          <Clock className="size-3.5 text-subtle-foreground" />
          {formatClock(hour, minute)}
        </span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-180"
          )}
        />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[11rem] p-2">
        <div className="mb-1 flex gap-1 px-1 text-center text-caption text-subtle-foreground">
          <span className="flex-1">小时</span>
          <span className="flex-1">分钟</span>
        </div>
        <div className="flex gap-1">
          <ScrollColumn
            label="小时"
            values={HOURS}
            selected={hour}
            onSelect={(nextHour) => onChange(nextHour, minute)}
          />
          <ScrollColumn
            label="分钟"
            values={MINUTES}
            selected={minute}
            onSelect={(nextMinute) => onChange(hour, nextMinute)}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}

function MinutePicker({
  minute,
  onChange,
  triggerClassName,
}: {
  minute: number
  onChange: (minute: number) => void
  triggerClassName?: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        className={cn(
          "field-surface focus-glow flex h-9 cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-body-sm text-foreground outline-hidden",
          triggerClassName
        )}
        aria-label={`选择分钟，当前第 ${minute} 分`}
      >
        <span className="tabular-nums">第 {minute} 分</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-180"
          )}
        />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[6.5rem] p-2">
        <div className="mb-1 px-1 text-center text-caption text-subtle-foreground">
          分钟
        </div>
        <ScrollColumn
          label="分钟"
          values={MINUTES}
          selected={minute}
          onSelect={onChange}
        />
      </PopoverContent>
    </Popover>
  )
}

function ScrollColumn({
  label,
  values,
  selected,
  onSelect,
}: {
  label: string
  values: number[]
  selected: number
  onSelect: (value: number) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)

  // 弹层每次打开时把选中项滚到中间（60 项否则从 0 开始，找当前值很费劲）
  useEffect(() => {
    const list = listRef.current
    if (!list) {
      return
    }
    const target = list.querySelector<HTMLElement>(
      `[data-value="${selected}"]`
    )
    if (!target) {
      return
    }
    const listRect = list.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    list.scrollTop +=
      targetRect.top -
      listRect.top -
      list.clientHeight / 2 +
      targetRect.height / 2
  }, [selected])

  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={label}
      className="h-44 min-w-0 flex-1 overflow-y-auto rounded-md [&::-webkit-scrollbar]:w-1.5"
    >
      {values.map((value) => {
        const active = value === selected
        return (
          <Button
            key={value}
            variant="bare"
            role="option"
            aria-selected={active}
            data-value={value}
            onClick={() => onSelect(value)}
            className={cn(
              "flex h-8 w-full items-center justify-center rounded-md text-body-sm tabular-nums transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-accent-strong font-semibold text-foreground"
                : "text-muted-foreground hover:bg-accent"
            )}
          >
            {String(value).padStart(2, "0")}
          </Button>
        )
      })}
    </div>
  )
}

function WeekdayPicker({
  weekdays,
  onChange,
}: {
  weekdays: number[]
  onChange: (weekdays: number[]) => void
}) {
  const [open, setOpen] = useState(false)
  const ordered = WEEKDAY_ORDER.filter((day) => weekdays.includes(day))
  const summary = ordered.length
    ? ordered.map((day) => WEEKDAY_LABELS[day]).join("、")
    : "请选择星期"

  const toggle = (day: number) => {
    if (weekdays.includes(day)) {
      // 与 ZCode 一致：最后一个星期不能被清空
      if (weekdays.length === 1) {
        return
      }
      onChange(weekdays.filter((item) => item !== day))
      return
    }
    onChange([...weekdays, day])
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        className="field-surface focus-glow flex h-9 w-full cursor-pointer items-center justify-between gap-2.5 rounded-lg px-3 text-body-sm text-foreground outline-hidden"
        aria-label={`选择星期，当前 ${summary}`}
      >
        <span className="truncate">{summary}</span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-(--duration-fast) ease-spring",
            open && "rotate-180"
          )}
        />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-2">
        <div className="grid grid-cols-4 gap-1">
          {WEEKDAY_ORDER.map((day) => {
            const active = weekdays.includes(day)
            return (
              <Button
                key={day}
                variant="bare"
                aria-pressed={active}
                onClick={() => toggle(day)}
                className={cn(
                  "flex h-8 items-center justify-center gap-1 rounded-md border text-label transition-colors duration-(--duration-instant) ease-glass focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-input bg-accent-strong font-semibold text-foreground"
                    : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
                )}
              >
                {active ? <Check className="size-3" /> : null}
                {WEEKDAY_LABELS[day].replace("周", "")}
              </Button>
            )
          })}
        </div>
        <p className="mt-2 px-0.5 text-caption text-subtle-foreground">
          至少保留一天；点击外部关闭。
        </p>
      </PopoverContent>
    </Popover>
  )
}
