import {
  Action,
  ActionPanel,
  Cache,
  Color,
  getPreferenceValues,
  Icon,
  Keyboard,
  List,
  openExtensionPreferences,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { useCallback, useEffect, useMemo, useState } from "react";

const execFileAsync = promisify(execFile);
const defaultDatabasePath = `${homedir()}/Library/Application Support/com.devolutions.remotedesktopmanager/Connections.db`;

// Uses the default Connections.db unless "Use custom Connections.db" is checked,
// in which case the file chosen in "Custom Connections.db" is used. Expands a leading "~".
function resolveDatabasePath(): string {
  const { useCustomDatabase, databasePath } =
    getPreferenceValues<Preferences>();
  const custom = databasePath?.trim();
  if (!useCustomDatabase || !custom) return defaultDatabasePath;
  return custom.replace(/^~(?=$|\/)/, homedir());
}

// When the "Search by IP Address" preference is off, host/IP matching is skipped.
function ipSearchEnabled(): boolean {
  return getPreferenceValues<Preferences>().enableIpSearch !== false;
}
type Connection = {
  id: string;
  name: string;
  groupName: string;
  connectionType: number;
  isFolder: boolean;
  lastUsed: string | null;
  // Host name or IP address from the entry's XML (<Url> for RDP, <Host> for SSH and similar). Empty if none.
  host: string;
  // Precomputed once at load time so search/sort doesn't redo the work on every keystroke.
  lastUsedTime: number | null;
  searchName: string;
  searchGroup: string;
};
function guidFromHex(hex: string): string {
  const value = hex.toLowerCase();
  const reverseBytes = (part: string) => part.match(/../g)!.reverse().join("");
  return `${reverseBytes(value.slice(0, 8))}-${reverseBytes(value.slice(8, 12))}-${reverseBytes(value.slice(12, 16))}-${value.slice(16, 20)}-${value.slice(20)}`;
}

// SQL expression that returns the text of the first <tag>…</tag> in the entry's XML DATA, or NULL.
// Done in SQL so the (large) DATA column never has to be piped back to Node.
function xmlTagValue(tag: string): string {
  const open = `'<${tag}>'`;
  const close = `'</${tag}>'`;
  const start = `instr(c.DATA, ${open}) + ${tag.length + 2}`;
  return `CASE WHEN instr(c.DATA, ${open}) > 0 THEN substr(c.DATA, ${start}, instr(substr(c.DATA, ${start}), ${close}) - 1) END`;
}

const hostExpression = `replace(replace(coalesce(nullif(${xmlTagValue("Url")}, ''), nullif(${xmlTagValue("Host")}, ''), ''), char(9), ''), char(10), '')`;

async function loadConnections(databasePath: string): Promise<Connection[]> {
  // Type 25 records are folder nodes. Keep them to reconstruct the tree, but do not display them as connections.
  // Aggregate ConnectionLog once with GROUP BY instead of a correlated subquery per connection.
  // ConnectionLog has no index on ConnectionID, so the old subquery scanned the whole log for every row.
  const query = `WITH last AS (
      SELECT ConnectionID, max(coalesce(StartDateTime, EndDateTime)) AS LastUsed
      FROM ConnectionLog
      GROUP BY ConnectionID
    )
    SELECT lower(hex(c.ID)) || char(9) || coalesce(c.Name, '') || char(9) || coalesce(c.GroupName, '') || char(9) || coalesce(c.ConnectionType, 0) || char(9) || coalesce(last.LastUsed, '') || char(9) || ${hostExpression}
    FROM Connections c
    LEFT JOIN last ON last.ConnectionID = c.ID
    WHERE c.Name IS NOT NULL AND c.Name != '[Root]'
    ORDER BY c.GroupName, c.Name;`;
  if (!existsSync(databasePath)) {
    throw new Error(
      `Connections.db not found at "${databasePath}". Check "Use custom Connections.db" and choose the file in the extension preferences.`,
    );
  }
  // No "-readonly": RDM's database uses WAL journaling, and when RDM is closed its -wal/-shm files
  // don't exist. A read-only sqlite3 can't create them, so the open fails. The query only SELECTs.
  let result: { stdout: string };
  try {
    result = await execFileAsync(
      "/usr/bin/sqlite3",
      ["-noheader", databasePath, query],
      { maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (error) {
    // Surface sqlite's own message instead of the (very long) failed command line.
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(
      stderr || (error instanceof Error ? error.message : String(error)),
    );
  }
  return result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [id, name, groupName, connectionType, lastUsed, host] =
        line.split("\t");
      const connection = {
        id: guidFromHex(id),
        name,
        groupName,
        connectionType: Number(connectionType),
        isFolder: Number(connectionType) === 25,
        lastUsed: lastUsed || null,
        host: (host ?? "").trim(),
      };
      return {
        ...connection,
        lastUsedTime: parseLastUsed(connection.lastUsed)?.getTime() ?? null,
        searchName: normalizeSearchValue(name),
        searchGroup: normalizeSearchValue(groupName),
      };
    });
}

function parseLastUsed(value: string | null): Date | null {
  if (!value) return null;
  const isoValue = value.replace(" ", "T").replace(/\.(\d{3})\d*/, ".$1");
  const date = new Date(isoValue);
  return Number.isNaN(date.getTime()) ? null : date;
}

function connectionUrl(connection: Connection): string {
  return `rdm://open?DataSource=00000000-0000-0000-0000-000000000000&Session=${connection.id}`;
}

// Counts are built once per loaded connection list (one pass), instead of one full scan per folder per render.
const folderCountCache = new WeakMap<Connection[], Map<string, number>>();

function folderConnectionCount(
  folderName: string,
  connections: Connection[],
): number {
  let counts = folderCountCache.get(connections);
  if (!counts) {
    counts = new Map();
    for (const connection of connections) {
      if (connection.isFolder || !connection.groupName) continue;
      // Credit this connection to its folder and every ancestor folder.
      const parts = connection.groupName.split("\\");
      for (let i = 1; i <= parts.length; i += 1) {
        const path = parts.slice(0, i).join("\\");
        counts.set(path, (counts.get(path) ?? 0) + 1);
      }
    }
    folderCountCache.set(connections, counts);
  }
  return counts.get(folderName) ?? 0;
}

function connectionCountLabel(count: number): string {
  return `${count} connection${count === 1 ? "" : "s"}`;
}

function normalizeSearchValue(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function matchesConnectionSearch(
  connection: Connection,
  normalizedQuery: string,
  rawQuery: string,
): boolean {
  const normalizedName = connection.searchName;
  const normalizedGroup = connection.searchGroup;
  if (!normalizedQuery && !rawQuery) return true;
  // Host/IP match uses the raw query (dots kept), so "10.1.2" doesn't also match "101.2.x.x".
  if (rawQuery && connection.host.toLowerCase().includes(rawQuery)) return true;
  if (!normalizedQuery) return false;
  if ((normalizedName + normalizedGroup).includes(normalizedQuery)) return true;

  // Also support combined queries such as "mailstan" and "mailhd":
  // match the first part in the connection name and the second part in its folder path.
  for (let split = 2; split <= normalizedQuery.length - 2; split += 1) {
    const namePart = normalizedQuery.slice(0, split);
    const folderPart = normalizedQuery.slice(split);
    if (
      normalizedName.includes(namePart) &&
      normalizedGroup.includes(folderPart)
    )
      return true;
  }
  return false;
}

function lastUsedDate(connection: Connection): Date | null {
  return connection.lastUsedTime === null
    ? null
    : new Date(connection.lastUsedTime);
}

function lastUsedLabel(connection: Connection): string | null {
  const date = lastUsedDate(connection);
  if (!date) return null;
  const elapsedMinutes = Math.max(
    0,
    Math.floor((Date.now() - date.getTime()) / 60000),
  );
  if (elapsedMinutes < 60) return `${Math.max(1, elapsedMinutes)}m`;
  if (elapsedMinutes < 1440) return `${Math.floor(elapsedMinutes / 60)}h`;
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    day: "numeric",
  }).format(date);
}

function lastUsedAccessory(connection: Connection) {
  const date = lastUsedDate(connection);
  const label = lastUsedLabel(connection);
  return date && label
    ? {
        tag: { value: label, color: Color.Yellow },
        icon: Icon.Clock,
        tooltip: `Last used: ${date.toLocaleString()}`,
      }
    : null;
}

function connectionAccessories(connection: Connection): List.Item.Accessory[] {
  const accessories: List.Item.Accessory[] = [];
  if (connection.host)
    accessories.push({ text: connection.host, tooltip: "Host" });
  const lastUsed = lastUsedAccessory(connection);
  if (lastUsed) accessories.push(lastUsed);
  return accessories;
}

function openConnection(connection: Connection) {
  return async () => {
    try {
      await execFileAsync("/usr/bin/open", [connectionUrl(connection)]);
      await showToast({
        style: Toast.Style.Success,
        title: `Opening ${connection.name}`,
      });
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not open connection",
        message: String(error),
      });
    }
  };
}

function FolderView({
  folderName,
  connections,
}: {
  folderName: string;
  connections: Connection[];
}) {
  const { push } = useNavigation();
  const [searchText, setSearchText] = useState("");
  const prefix = `${folderName}\\`;
  const childFolders = [
    ...new Set(
      connections
        .flatMap((connection) =>
          connection.groupName ? [connection.groupName] : [],
        )
        .filter((groupName) => groupName.startsWith(prefix))
        .map((groupName) => {
          const separator = groupName.indexOf("\\", prefix.length);
          return separator === -1 ? groupName : groupName.slice(0, separator);
        }),
    ),
  ]
    .filter((childFolder) => childFolder !== folderName)
    .sort();
  const directConnections = connections.filter(
    (connection) => !connection.isFolder && connection.groupName === folderName,
  );
  const normalizedSearch = searchText.trim().toLowerCase();
  const searching = normalizedSearch.length > 0;
  const folderConnections = connections.filter(
    (connection) =>
      !connection.isFolder &&
      (connection.groupName === folderName ||
        connection.groupName.startsWith(prefix)),
  );
  const queryKey = normalizeSearchValue(normalizedSearch);
  const searchConnections = folderConnections.filter((connection) =>
    matchesConnectionSearch(
      connection,
      queryKey,
      ipSearchEnabled() ? normalizedSearch : "",
    ),
  );
  const visibleChildFolders = searching
    ? childFolders.filter((childFolder) =>
        childFolder.toLowerCase().includes(normalizedSearch),
      )
    : childFolders;
  const visibleConnections = searching ? searchConnections : directConnections;

  return (
    <List
      searchBarPlaceholder={`Search in ${folderName}`}
      onSearchTextChange={setSearchText}
    >
      {visibleChildFolders.map((childFolder) => (
        <List.Item
          key={`folder:${childFolder}`}
          icon={{ source: Icon.Folder, tintColor: Color.Orange }}
          title={childFolder.split("\\").pop() ?? childFolder}
          subtitle={childFolder}
          accessories={[
            {
              text: connectionCountLabel(
                folderConnectionCount(childFolder, connections),
              ),
            },
          ]}
          actions={
            <ActionPanel>
              <Action
                title="Open Folder"
                icon={Icon.ArrowRight}
                onAction={() =>
                  push(
                    <FolderView
                      folderName={childFolder}
                      connections={connections}
                    />,
                  )
                }
              />
            </ActionPanel>
          }
        />
      ))}
      {visibleConnections.map((connection) => (
        <List.Item
          key={connection.id}
          icon={{ source: Icon.Network, tintColor: Color.Blue }}
          title={connection.name}
          subtitle={connection.groupName}
          accessories={connectionAccessories(connection)}
          actions={
            <ActionPanel>
              <Action
                title="Open Connection"
                icon={Icon.ArrowRight}
                onAction={openConnection(connection)}
              />
              <Action.CopyToClipboard
                title="Copy RDM Link"
                content={connectionUrl(connection)}
              />
              {connection.host && (
                <Action.CopyToClipboard
                  title="Copy Host"
                  content={connection.host}
                  shortcut={Keyboard.Shortcut.Common.Copy}
                />
              )}
            </ActionPanel>
          }
        />
      ))}
    </List>
  );
}

// Shows the last loaded list instantly from Raycast's cache, then refreshes from the DB in the background.
// (Replaces @raycast/utils' useCachedPromise, whose node-fetch dependency triggers Node's punycode deprecation warning.)
const connectionsCache = new Cache();

function useConnections(databasePath: string) {
  const cacheKey = `connections:v1:${databasePath}`;
  const [data, setData] = useState<Connection[] | undefined>(() => {
    try {
      const cached = connectionsCache.get(cacheKey);
      return cached ? (JSON.parse(cached) as Connection[]) : undefined;
    } catch {
      return undefined;
    }
  });
  const [isLoading, setIsLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    loadConnections(databasePath)
      .then((result) => {
        if (cancelled) return;
        setData(result);
        connectionsCache.set(cacheKey, JSON.stringify(result));
        // Confirm manual refreshes, including which file was read.
        if (reloadToken > 0) {
          const count = result.filter((c) => !c.isFolder).length;
          showToast({
            style: Toast.Style.Success,
            title: `Loaded ${count} connection${count === 1 ? "" : "s"}`,
            message: databasePath,
          });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        showToast({
          style: Toast.Style.Failure,
          title: "Could not load RDM connections",
          message: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [databasePath, cacheKey, reloadToken]);

  const revalidate = useCallback(
    () => setReloadToken((token) => token + 1),
    [],
  );
  return { data, isLoading, revalidate };
}

export default function SearchConnections() {
  const databasePath = resolveDatabasePath();
  const { data, isLoading, revalidate } = useConnections(databasePath);
  const { push } = useNavigation();
  const { showFolders, showRecent, showRecentAtStart } =
    getPreferenceValues<Preferences.SearchConnections>();
  const [searchText, setSearchText] = useState("");
  const connections = data ?? [];
  const allFolders = useMemo(
    () =>
      [
        ...new Set(
          connections.flatMap((connection) =>
            connection.groupName ? [connection.groupName] : [],
          ),
        ),
      ].sort(),
    [connections],
  );
  const normalizedSearch = searchText.trim().toLowerCase();
  const searching = normalizedSearch.length > 0;
  const visibleFolders = searching
    ? allFolders.filter((folder) =>
        folder.toLowerCase().includes(normalizedSearch),
      )
    : allFolders.filter((folder) => !folder.includes("\\"));
  const queryKey = normalizeSearchValue(normalizedSearch);
  const visibleConnections = connections.filter((connection) => {
    if (connection.isFolder) return false;
    if (searching) {
      return matchesConnectionSearch(
        connection,
        queryKey,
        ipSearchEnabled() ? normalizedSearch : "",
      );
    }
    return !showFolders || connection.groupName === "";
  });
  const recentConnections = useMemo(
    () =>
      connections
        .filter(
          (connection) =>
            !connection.isFolder && connection.lastUsedTime !== null,
        )
        .sort((a, b) => b.lastUsedTime! - a.lastUsedTime!)
        .slice(0, 8),
    [connections],
  );
  const recentIds = new Set(
    recentConnections.map((connection) => connection.id),
  );
  const regularConnections = searching
    ? visibleConnections
    : showRecent
      ? visibleConnections.filter((connection) => !recentIds.has(connection.id))
      : visibleConnections;

  const recentSection =
    !searching && showRecent && recentConnections.length > 0 ? (
      <List.Section title="Recent">
        {recentConnections.map((connection) => (
          <List.Item
            key={`recent:${connection.id}`}
            icon={{ source: Icon.Network, tintColor: Color.Blue }}
            title={connection.name}
            subtitle={connection.groupName || "Root"}
            accessories={connectionAccessories(connection)}
            actions={
              <ActionPanel>
                <Action
                  title="Open Connection"
                  icon={Icon.ArrowRight}
                  onAction={openConnection(connection)}
                />
                <Action.CopyToClipboard
                  title="Copy RDM Link"
                  content={connectionUrl(connection)}
                />
                {connection.host && (
                  <Action.CopyToClipboard
                    title="Copy Host"
                    content={connection.host}
                    shortcut={Keyboard.Shortcut.Common.Copy}
                  />
                )}
              </ActionPanel>
            }
          />
        ))}
      </List.Section>
    ) : null;

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Search RDM connections"
      throttle
      onSearchTextChange={setSearchText}
    >
      {showRecentAtStart && recentSection}
      {showFolders &&
        visibleFolders.map((folder) => (
          <List.Item
            key={`folder:${folder}`}
            icon={{ source: Icon.Folder, tintColor: Color.Orange }}
            title={folder.split("\\").pop() ?? folder}
            subtitle={folder}
            accessories={[
              {
                text: connectionCountLabel(
                  folderConnectionCount(folder, connections),
                ),
              },
            ]}
            actions={
              <ActionPanel>
                <Action
                  title="Open Folder"
                  icon={Icon.ArrowRight}
                  onAction={() =>
                    push(
                      <FolderView
                        folderName={folder}
                        connections={connections}
                      />,
                    )
                  }
                />
              </ActionPanel>
            }
          />
        ))}
      {regularConnections.map((connection) => (
        <List.Item
          key={connection.id}
          icon={{ source: Icon.Network, tintColor: Color.Blue }}
          title={connection.name}
          subtitle={connection.groupName || "Root"}
          accessories={connectionAccessories(connection)}
          actions={
            <ActionPanel>
              <Action
                title="Open Connection"
                icon={Icon.ArrowRight}
                onAction={openConnection(connection)}
              />
              <Action.CopyToClipboard
                title="Copy RDM Link"
                content={connectionUrl(connection)}
              />
              {connection.host && (
                <Action.CopyToClipboard
                  title="Copy Host"
                  content={connection.host}
                  shortcut={Keyboard.Shortcut.Common.Copy}
                />
              )}
            </ActionPanel>
          }
        />
      ))}
      {!showRecentAtStart && recentSection}
      {!isLoading &&
        data !== undefined &&
        !connections.some((connection) => !connection.isFolder) && (
          <List.Item
            key="no-connections"
            icon={{ source: Icon.Warning, tintColor: Color.Yellow }}
            title="No connections found in this database"
            subtitle={databasePath}
            actions={
              <ActionPanel>
                <Action
                  title="Open Extension Preferences"
                  icon={Icon.Gear}
                  onAction={openExtensionPreferences}
                />
                <Action.CopyToClipboard
                  title="Copy Database Path"
                  content={databasePath}
                />
              </ActionPanel>
            }
          />
        )}
      <List.Item
        key="refresh"
        title="Refresh Connections"
        subtitle={databasePath}
        icon={{ source: Icon.Repeat, tintColor: Color.Green }}
        actions={
          <ActionPanel>
            <Action
              title="Refresh Connections"
              icon={Icon.Repeat}
              onAction={revalidate}
            />
          </ActionPanel>
        }
      />
    </List>
  );
}
