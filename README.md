# Living Library

Living Library is a personal Magic: The Gathering collection manager. Browse
Scryfall printings, organize copies in multiple binders, and export your
collections for backup or transfer.

## Install

Use a build from [GitHub Releases](https://github.com/InsaaneUnicorn/Living-Library/releases)
when one is available, or follow the local build instructions below. The
desktop builds use Electron. Phones and tablets use the hosted web app.

### Windows

1. Choose the Setup executable for your PC. Use `LivingLibrary-win32-x64-Setup.exe`
   for most PCs, or an ARM64 build for a Windows on Arm device when available.
2. Run the installer from a source you trust and open Living Library from the
   Start menu. The installer includes the app runtime.
3. When a published update is ready, the app downloads it in the background
   and offers to restart.

### macOS

1. Choose the ZIP for your Mac. Use `darwin-arm64` for Apple silicon or
   `darwin-x64` for Intel.
2. Unzip the download, move `living-library.app` to **Applications**, and open
   it. Use a signed and notarized build for distribution. For local development,
   the source commands below also open the app on macOS.
3. To update, close the app and replace it with the newer build in
   **Applications**. Automatic updates are configured for Windows.

### iOS and iPadOS

1. Open your hosted Living Library [**HTTPS** address](https://insaaneunicorn.github.io/Living-Library) in Safari.
2. Tap **Share → Add to Home Screen**. Turn on **Open as Web App** when offered,
   then tap **Add**.
3. Open Living Library from its Home Screen icon.

See [Apple’s web app installation instructions](https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26).

### Android

1. Open your hosted Living Library [**HTTPS** address](https://insaaneunicorn.github.io/Living-Library) in an up-to-date Chrome browser.
2. Tap **⋮ → Install and create shortcut → Install** when offered. Some Chrome
   versions list this under **Add to Home screen**.
3. Open Living Library from the Home screen or app drawer. You can also use it
   directly in Chrome.

See [Chrome’s web app instructions for Android](https://support.google.com/chrome/answer/9658361?co=GENIE.Platform%3DAndroid&hl=en).

## Using Living Library

### Find and add cards

- On first use, let the catalog download from Scryfall. **Refresh Catalog**
  checks for an update. When a newer snapshot is available, the app downloads
  it, then writes only new or changed printings and removes printings missing
  from the snapshot. Binders stay on the device and are not synced.
- Open **Show Card Catalog**. Search by a partial card name or an exact Scryfall
  ID. Open the **Filters** tab on the left to filter by language, set, playable
  format, or finish, then click **Apply Filters**. **Secret Lair Printings**
  narrows the list to Secret Lair sets.
- Open a printing to see its artwork, collector number, finish options, owned
  copies, and format legalities. Use **Show other face** for double-faced cards.
- Choose a finish, click **Add to Binder**, select the destination binder if
  needed, and choose an empty pocket. The binder keeps that exact printing
  and finish.

### Manage binders

- Use **My Binders → New Binder** to make a binder. Use the **Active binder**
  menu to switch between saved binders and **Rename Binder** to change a name.
- In **Show Binder**, use **Previous** and **Next** to turn spreads and
  **Add Spread** to add pockets. Select a card in the custom layout, then
  select an empty or occupied pocket to move or swap it.
- Select an occupied pocket for **Card Details**, **Tag Card**, or
  **Remove Card**. Use **Select Cards** to select copies across spreads and
  filtered results. Click cards individually or use **Select All on Spread**
  (**Select All on Page** in filtered results), then choose **Add Tag** or
  **Remove Selected**. Removal asks for confirmation.
- In **My Binders**, use **Remove All Cards** to empty the active binder and
  keep its settings and pages. Use **Delete Binder** to delete it and all its
  cards. Both actions ask for confirmation. Deleting your last binder opens a
  new, empty binder.

### Search, filter, and sort

- In **Show Binder**, the navbar searches the active binder by a partial card
  name or exact Scryfall ID.
- Open the **Filters** tab to combine card type, mana color, mana cost or value,
  set, playable format, and tag. **Playable in** includes legal and restricted
  cards for the selected format. Use `{2}{U}` for a printed mana cost or `3`
  for mana value. Separate multiple sets with commas.
- Sort by tag or choose **Settings priorities** to use your own rules. Set
  their order under **Settings → Binder sorting**. Earlier rules take priority
  and later rules break ties. **Custom binder slot** uses saved pocket order.
- Click **Custom Layout** to clear filters and return to your saved pockets.

### Customize and back up binders

- Open **Settings** to change the theme, binding, rows, columns, and cover title.
  You can add front and back cover images and place text or image stickers.
  Click **Save Settings** to keep your changes.
- In **My Binders**, select a binder and click **Export JSON** or **Export CSV**.
  Backups include pocket positions, tags, finishes, cover settings, and sort
  priorities. Artwork loads from the local catalog’s matching printing.
- Use **Import Binder** to restore a Living Library backup or import an
  Archidekt collection CSV into a separate binder.

### Import from Archidekt

1. In Archidekt's **Collection**, open **Export** and choose CSV. Check
   **Quantity**, **Scryfall ID**, and **Foil**. Add **Condition**, **Language**,
   and **Tags** to bring those details along. **Card Name** makes the CSV easier
   to read. Scryfall ID identifies the printing, and extra columns are ignored.
2. In Living Library, open **My Binders → Import Binder** and select the CSV.
   The file name becomes the new binder's name. Each CSV row uses one pocket
   and keeps its quantity. Artwork loads when the printing is available in the
   local catalog.

Archidekt has no pocket field. To specify positions, add an optional **Slot**
column to the CSV. Slot `0` is the first pocket, `1` the second, and so on
across pages. Leave slots blank to fill the first available pockets in CSV
order. Each explicit slot must be unique.

Binders are stored locally on each device and browser profile. Use export and
import to move them between devices. Save a backup before clearing app data or
switching to a different hosting address.

### How to import from Arkideckt
Select the following fields in Arkedeckt when you Export:
- Quantity
- Card Name
- Foil
- Condition
- Language
- Tags
- Scryfall ID
Now you can just import that file into Living Library as normal. It will create a whole new binder instead of adding it to a binder that already exists.

## Credits

The recolored [Book Open icon](https://fontawesome.com/icons/book-open?f=classic&s=solid)
is from [Font Awesome Free](https://fontawesome.com/license/free).
