/// <reference types="@raycast/api">

/* 🚧 🚧 🚧
 * This file is auto-generated from the extension's manifest.
 * Do not modify manually. Instead, update the `package.json` file.
 * 🚧 🚧 🚧 */

/* eslint-disable @typescript-eslint/ban-types */

type ExtensionPreferences = {
  /** Connections Database - When unchecked, the default ~/Library/Application Support/com.devolutions.remotedesktopmanager/Connections.db is used. Check to use the file selected below. */
  "useCustomDatabase": boolean,
  /** Custom Connections.db - Only used when "Use custom Connections.db" is checked. */
  "databasePath"?: string,
  /** Search by IP Address - Also match the search text against each connection's host name or IP address */
  "enableIpSearch": boolean,
  /** Show Folders - Show folders as separate navigable items in the connection list */
  "showFolders": boolean,
  /** Show Recent - Show recently used connections in a separate Recent section */
  "showRecent": boolean,
  /** Show Recent at Start of List - Place the Recent section at the start of the list instead of after folders and connections */
  "showRecentAtStart": boolean
}

/** Preferences accessible in all the extension's commands */
declare type Preferences = ExtensionPreferences

declare namespace Preferences {
  /** Preferences accessible in the `search-connections` command */
  export type SearchConnections = ExtensionPreferences & {}
}

declare namespace Arguments {
  /** Arguments passed to the `search-connections` command */
  export type SearchConnections = {}
}

