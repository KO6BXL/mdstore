# mdstore

Stores ordinary files on a MiniDisc using a Sony NetMD recorder. Use it from the command line, from a file browser
in your web browser, or by mounting the disc as a folder. Files carry checksums and error correction, so damaged
sectors can often be repaired.

Tested only on Linux, with these players:

| Player | Firmware | Notes |
|---|---|---|
| Sony MZ-N510 | S1.600 | Used for most of the testing |
| Sony MZ-N505 | R1.300 | Works, but slow: writing and checking a 4.2 MB file took about 7 minutes |

Reading files back needs a player supported by [netmd-exploits](https://www.npmjs.com/package/netmd-exploits). Players whose
firmware version starts with R, like the MZ-N505, have to use a slower way of reading.

> **Warnings**
> - **Do not play data tracks.** They are noise.
> - Do not unplug the player mid-transfer. Reading runs patched code in the player's RAM.
> - This is an early version. Do not keep your only copy of anything on a MiniDisc.

## Install
You need Node.js and [pnpm](https://pnpm.io) (tested with Node 26 and pnpm 11). Mounting also needs python3 and libfuse3.
Use pnpm rather than npm, because the dependency settings are in `pnpm-workspace.yaml`.

From a copy of this repository:

    pnpm install
    mkdir -p ~/.local/bin
    ln -s "$PWD/mdstore.cjs" ~/.local/bin/mdstore    # optional: puts it on your PATH

### USB permission
If you see "No permission to use the player over USB", create `/etc/udev/rules.d/70-netmd.rules` containing:

    SUBSYSTEM=="usb", ATTRS{idVendor}=="054c", TAG+="uaccess"

Then run `sudo udevadm control --reload` and plug the player in again. `054c` is Sony.

## Usage
Plug in the player with a disc in it.

    mdstore ls                       # list files and free space
    mdstore put notes.txt photos/    # write files or folders (--verify reads them back)
    mdstore get notes.txt -o out     # read files back (--all for everything)
    mdstore verify                   # check every file on the disc
    mdstore mv notes.txt old.txt     # rename or move
    mdstore rm old.txt               # delete
    mdstore format --yes             # erase the whole disc, music included
    mdstore gui                      # file browser
    mdstore                          # full help

To try it without a player, set `MDSTORE_FAKE` to a folder that will act as the disc:

    MDSTORE_FAKE=/tmp/disc mdstore gui

Tick **Compress** in the file browser (on by default) to make the files you add take less space. They keep their names and open
as usual: `get`, the file browser and the mounted folder all decompress them while reading. Files that would not shrink, such as
photos and zips, are stored as they are. `put` and the mounted folder never compress the files you add.

In the file browser, click a file name to preview text, images, audio, video and PDFs without saving them. The whole file is
read from the disc first, then kept until the disc changes or you choose Refresh. Archives and Office files are saved instead.

Tick **Bundle** before adding a folder to store it as one track with one name. That is the way to fit many small files on a
disc. A bundle (📦) opens like a folder, and you can view or save the files in it one by one. With **Compress** ticked, each file in it
is compressed. If you add several loose files, you are asked for a name for their bundle.

- A bundle can be renamed, moved, deleted or replaced, but the files in it can't be changed one by one.
- Opening a file in a bundle reads the whole bundle from the disc first, then keeps it until the disc changes. Smaller bundles open faster.
- If a bundle was written on another computer, it is also read once to list what is in it. After that the list is kept in
  `~/.cache/mdstore/bundles.json`.
- `mdstore get pics` saves a bundle as a folder, and `mdstore get pics/one.jpg` saves one file from it.

When you add files that are already on the disc, choose **Skip** to add only the missing ones, or **Replace**.

If the player goes away while files are being written, the rest wait, and writing carries on once the player is back with the same
disc. If the disc looks different, it asks first. Keep the page open: what is waiting is lost when it closes. An interrupted write can
leave an untitled track, which you can delete from the list. mdstore leaves it alone, as it can't tell it from your own recordings.

## Mounting
    mdstore mount [folder]      # default ~/MiniDisc
    mdstore status
    mdstore umount              # finishes writing first

- A file is read from the disc in full the first time a program opens and reads it, then kept in `~/.cache/mdstore` until unmount.
- Changes are cached at once and written after 4 quiet seconds, then read back to check them (`--no-verify` skips that).
  Any edit rewrites the whole file, compressed again if it was added that way. Replacing a file, as many editors do when saving,
  stores the new one uncompressed. `fsync` only reaches the cache.
- `mdstore umount` refuses to unmount if writing fails. A plain `fusermount3 -u` returns at once and keeps writing in the background.
- Files that never reached the disc are saved to `~/mdstore-unsaved-<time>`, or recovered there by the next mount after a crash.
- Bundles appear as folders and are read-only inside: copy files out, or rename the whole bundle. To delete one, unmount and use
  `mdstore rm` or the file browser. Programs that look into every folder make the player read bundles whose contents are not known yet.
- Every change first checks that the same disc is in the player.
- Not kept: empty folders, permissions, links, and modification times changed without changing the contents. Music tracks are not shown.
- The other mdstore commands and the GUI refuse to run while mounted.
- Log: `~/.cache/mdstore/mount.log`.

## Limits
- About 140 MB per 80-minute disc, 254 files, no editing in place.
- All file names share about 1,700 characters, folder names included. With names of 30 characters that is about 50 files, however small.
  `ls` and the file browser show how much is left. Use short names, or bundle large numbers of small files.
- Compressed files can hold more than that, but how much more depends on their contents.
- Accents are simplified in listings. The original name is restored on `get`, unless the file was moved or renamed.

## Tests
These use a simulated disc, so no player is needed:

    pnpm test              # file format and GUI
    pnpm run test:cli      # commands
    pnpm run test:mount    # mounting, with random operations and simulated failures

These use the real player:

- `test/fs_hardware.sh` mounts the disc and leaves your files alone (takes about 4 minutes).
- `test/hardware.sh --erase-disc` **erases the disc**.

`experiments/` holds the early scripts used to work out the approach. They are not needed to use mdstore.

## Format
One file is one LP2 track titled `<name>*<size in base 36>`. The track is a series of 2112-byte blocks, one per disc sector
(11 frames of 192 bytes). Integers are little-endian.

| Offset | Size | Field |
|---|---|---|
| 0 | 2 | `MD` |
| 2 | 1 | version, 1 |
| 3 | 1 | type: 0 header, 1 data, 2 parity |
| 4 | 4 | block index within its type |
| 8 | 4 | random file id |
| 12 | 4 | CRC-32 of the block with this field zeroed |
| 16 | 2096 | payload |

Order: header, data, header, parity, header (repeated if needed to make the count even).
The header is zero-padded JSON: `name, size, mtime, sha256` (of the original), `enc` (`raw` or `gzip`), `stored` (encoded size),
`blocks`, `groups`, `parity` (rows per group).

A bundle is a file whose name ends with `/`, both in the header and in the title (`pics/*5k2`). Its contents are an ordinary ZIP archive.

Recovery is Reed-Solomon erasure coding over GF(256), polynomial 0x11d. Data block `i` is in group `i % groups`, column
`floor(i / groups)`. Parity block `p` is in group `p % groups`, row `floor(p / groups)`, and equals the sum of
`data[col] / ((255 - row) xor col)`.

## Licence
GPL-2.0-only, see [LICENSE](LICENSE). `lib/vendor/mfusepy.py` is bundled under the ISC licence, included at the top of that file.
Built on [netmd-js](https://www.npmjs.com/package/netmd-js) and netmd-exploits.
