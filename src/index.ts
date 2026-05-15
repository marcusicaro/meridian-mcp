#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { DateTime } from "luxon";

const server = new Server(
  { name: "meridian-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

const TOOLS = [
  {
    name: "convert_time",
    description:
      "Convert a time from one IANA timezone to another. Useful for scheduling across distributed teams.",
    inputSchema: {
      type: "object",
      properties: {
        time: {
          type: "string",
          description:
            "Time as HH:mm (24h, e.g. '14:30') or a full ISO datetime ('2026-05-15T14:30').",
        },
        from_timezone: {
          type: "string",
          description:
            "IANA timezone the input time is in (e.g. 'America/Sao_Paulo', 'Pacific/Auckland').",
        },
        to_timezone: {
          type: "string",
          description: "IANA timezone to convert into.",
        },
        date: {
          type: "string",
          description:
            "Optional date (YYYY-MM-DD) when 'time' is HH:mm only. Defaults to today in from_timezone.",
        },
      },
      required: ["time", "from_timezone", "to_timezone"],
    },
  },
  {
    name: "current_time",
    description: "Get the current time across one or more IANA timezones.",
    inputSchema: {
      type: "object",
      properties: {
        timezones: {
          type: "array",
          items: { type: "string" },
          description:
            "IANA timezone names (e.g. ['America/Sao_Paulo', 'Europe/London', 'Pacific/Auckland']).",
        },
      },
      required: ["timezones"],
    },
  },
  {
    name: "find_meeting_slot",
    description:
      "Find the overlapping working-hour window for a set of participants in different timezones on a given date, and suggest a meeting slot of the requested duration.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description:
            "Date to search, in YYYY-MM-DD. Treated as the same local calendar date in each participant's timezone.",
        },
        participants: {
          type: "array",
          description: "List of participants with timezones and optional working hours.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              timezone: {
                type: "string",
                description: "IANA timezone (e.g. 'America/Sao_Paulo').",
              },
              work_start: {
                type: "string",
                description: "Local work-day start as HH:mm. Defaults to '09:00'.",
              },
              work_end: {
                type: "string",
                description: "Local work-day end as HH:mm. Defaults to '17:00'.",
              },
            },
            required: ["name", "timezone"],
          },
        },
        duration_minutes: {
          type: "number",
          description: "Meeting duration in minutes. Defaults to 30.",
        },
      },
      required: ["date", "participants"],
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    switch (name) {
      case "convert_time":
        return text(convertTime(args as unknown as ConvertTimeArgs));
      case "current_time":
        return text(currentTime(args as unknown as CurrentTimeArgs));
      case "find_meeting_slot":
        return text(findMeetingSlot(args as unknown as FindMeetingSlotArgs));
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return text(`Error: ${(err as Error).message}`, true);
  }
});

function text(content: string, isError = false) {
  return { content: [{ type: "text" as const, text: content }], isError };
}

interface ConvertTimeArgs {
  time: string;
  from_timezone: string;
  to_timezone: string;
  date?: string;
}

function parseInputTime(time: string, zone: string, date?: string): DateTime {
  if (/^\d{2}:\d{2}$/.test(time)) {
    const baseDate = date ?? DateTime.now().setZone(zone).toISODate();
    const dt = DateTime.fromISO(`${baseDate}T${time}`, { zone });
    if (!dt.isValid) {
      throw new Error(`Invalid time in zone ${zone}: ${dt.invalidReason}`);
    }
    return dt;
  }
  const dt = DateTime.fromISO(time, { zone });
  if (!dt.isValid) {
    throw new Error(`Invalid datetime: ${dt.invalidReason}`);
  }
  return dt;
}

function convertTime(args: ConvertTimeArgs): string {
  const src = parseInputTime(args.time, args.from_timezone, args.date);
  const dst = src.setZone(args.to_timezone);
  if (!dst.isValid) {
    throw new Error(`Invalid destination timezone: ${args.to_timezone}`);
  }
  const srcDate = DateTime.fromISO(src.toISODate() ?? "");
  const dstDate = DateTime.fromISO(dst.toISODate() ?? "");
  const dayDelta = Math.round(dstDate.diff(srcDate, "days").days);
  const note =
    dayDelta === 0
      ? "same day"
      : dayDelta > 0
        ? `+${dayDelta} day`
        : `${dayDelta} day`;
  return [
    `${src.toFormat("yyyy-LL-dd HH:mm")} ${args.from_timezone} (UTC${src.toFormat("ZZ")})`,
    `→ ${dst.toFormat("yyyy-LL-dd HH:mm")} ${args.to_timezone} (UTC${dst.toFormat("ZZ")}) [${note}]`,
  ].join("\n");
}

interface CurrentTimeArgs {
  timezones: string[];
}

function currentTime(args: CurrentTimeArgs): string {
  if (!args.timezones?.length) {
    throw new Error("Provide at least one timezone.");
  }
  return args.timezones
    .map((tz) => {
      const dt = DateTime.now().setZone(tz);
      if (!dt.isValid) return `${tz}: invalid timezone`;
      return `${tz}: ${dt.toFormat("yyyy-LL-dd HH:mm:ss ZZZZ")}`;
    })
    .join("\n");
}

interface Participant {
  name: string;
  timezone: string;
  work_start?: string;
  work_end?: string;
}

interface FindMeetingSlotArgs {
  date: string;
  participants: Participant[];
  duration_minutes?: number;
}

function findMeetingSlot(args: FindMeetingSlotArgs): string {
  const duration = args.duration_minutes ?? 30;
  if (!args.participants?.length) {
    throw new Error("Need at least one participant.");
  }

  const windows = args.participants.map((p) => {
    const start = DateTime.fromISO(`${args.date}T${p.work_start ?? "09:00"}`, {
      zone: p.timezone,
    });
    const end = DateTime.fromISO(`${args.date}T${p.work_end ?? "17:00"}`, {
      zone: p.timezone,
    });
    if (!start.isValid || !end.isValid) {
      throw new Error(
        `Invalid timezone or working hours for ${p.name} (${p.timezone}).`,
      );
    }
    return {
      name: p.name,
      timezone: p.timezone,
      startUtc: start.toUTC().toMillis(),
      endUtc: end.toUTC().toMillis(),
    };
  });

  const overlapStart = Math.max(...windows.map((w) => w.startUtc));
  const overlapEnd = Math.min(...windows.map((w) => w.endUtc));
  const minutesAvailable = Math.floor((overlapEnd - overlapStart) / 60_000);

  if (minutesAvailable < duration) {
    const lines = [
      `No overlapping ${duration}-minute slot on ${args.date}.`,
      "",
      "Participant working windows (in UTC):",
      ...windows.map(
        (w) =>
          `- ${w.name} (${w.timezone}): ${DateTime.fromMillis(w.startUtc, { zone: "utc" }).toFormat("HH:mm")} – ${DateTime.fromMillis(w.endUtc, { zone: "utc" }).toFormat("HH:mm")}`,
      ),
    ];
    return lines.join("\n");
  }

  const slotStart = DateTime.fromMillis(overlapStart, { zone: "utc" });
  const slotEnd = slotStart.plus({ minutes: duration });

  return [
    `Overlap on ${args.date}: ${slotStart.toFormat("HH:mm")}–${DateTime.fromMillis(overlapEnd, { zone: "utc" }).toFormat("HH:mm")} UTC (${minutesAvailable} min available).`,
    `Suggested ${duration}-minute slot: ${slotStart.toFormat("HH:mm")}–${slotEnd.toFormat("HH:mm")} UTC`,
    "",
    "Local times for the suggested slot:",
    ...args.participants.map((p) => {
      const local = slotStart.setZone(p.timezone);
      return `- ${p.name} (${p.timezone}): ${local.toFormat("yyyy-LL-dd HH:mm ZZZZ")}`;
    }),
  ].join("\n");
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("meridian-mcp running on stdio");
