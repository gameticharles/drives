// Tests for Model.js, the parsing layer. Run with: node test/model.test.js
//
// Model.js is a QML JavaScript resource, so it has a `.pragma library` line
// and no module exports. Loading it here as plain source and evaluating it in
// a function scope keeps the shipped file free of a test-only export block
// while still letting the rules that decide "is this safe to eject?" be
// checked without a compositor.

const fs = require("fs")
const path = require("path")
const assert = require("assert")

const source = fs.readFileSync(path.join(__dirname, "..", "Model.js"), "utf8")
  .replace(/^\.pragma library\s*$/m, "")

// `new Function` bodies do not export their declarations, so collect every
// top-level name and return them explicitly.
const names = [
  ...source.matchAll(/^function ([A-Za-z_$][\w$]*)/gm),
  ...source.matchAll(/^var ([A-Za-z_$][\w$]*)/gm)
].map(m => m[1])
const api = new Function(source + "\nreturn {" + names.map(n => `${n}: ${n}`).join(",") + "};")()

let failures = 0
function test(name, fn) {
  try {
    fn()
    console.log("  ok   " + name)
  } catch (error) {
    failures++
    console.log("  FAIL " + name + "\n       " + error.message)
  }
}

function disk(overrides) {
  return Object.assign({
    name: "sdb", path: "/dev/sdb", type: "disk", rm: true, hotplug: true,
    size: 30784094208, tran: "usb", vendor: "USB", model: "SanDisk 3.2Gen1",
    label: null, fstype: null, mountpoint: null, children: []
  }, overrides)
}

function part(overrides) {
  return Object.assign({
    name: "sdb1", path: "/dev/sdb1", type: "part", rm: true, hotplug: true,
    size: 15728640000, fstype: "vfat", label: "STICK", partlabel: null,
    mountpoint: null, fsavail: null, fssize: null, fsused: null, children: []
  }, overrides)
}

function tree(devices) {
  return JSON.stringify({ blockdevices: devices })
}

console.log("Model.parse")

test("finds a removable USB disk and its partitions", () => {
  const devices = api.parse(tree([disk({ children: [part({})] })]))
  assert.strictEqual(devices.length, 1)
  assert.strictEqual(devices[0].title, "USB SanDisk 3.2Gen1")
  assert.strictEqual(devices[0].volumes.length, 1)
  assert.strictEqual(devices[0].volumes[0].title, "STICK")
})

test("ignores a fixed internal disk", () => {
  const devices = api.parse(tree([disk({ name: "nvme0n1", rm: false, hotplug: false, tran: "nvme" })]))
  assert.strictEqual(devices.length, 0)
})

test("ignores zram, loop, and device-mapper nodes", () => {
  for (const name of ["zram0", "loop0", "dm-0"]) {
    const devices = api.parse(tree([disk({ name, rm: true })]))
    assert.strictEqual(devices.length, 0, name + " should be skipped")
  }
})

test("refuses to offer the disk the system is running from", () => {
  // A USB-booted or Thunderbolt-attached system disk reports itself as
  // removable; ejecting it would take the machine down.
  const devices = api.parse(tree([
    disk({ children: [part({ mountpoint: "/" }), part({ name: "sdb2", path: "/dev/sdb2", mountpoint: "/boot" })] })
  ]))
  assert.strictEqual(devices.length, 0)
})

test("keeps a drive whose mount point merely looks systemish", () => {
  const devices = api.parse(tree([disk({ children: [part({ mountpoint: "/run/media/wian47/BACKUP" })] })]))
  assert.strictEqual(devices.length, 1)
  assert.strictEqual(devices[0].volumes[0].mounted, true)
})

test("treats a disk with no partition table as one volume", () => {
  const devices = api.parse(tree([disk({ fstype: "exfat", label: "RAW", children: [] })]))
  assert.strictEqual(devices[0].volumes.length, 1)
  assert.strictEqual(devices[0].volumes[0].fstypeLabel, "exFAT")
  assert.strictEqual(devices[0].volumes[0].fsPath, "/dev/sdb")
})

test("reports an empty, unformatted disk with no volumes", () => {
  const devices = api.parse(tree([disk({ children: [] })]))
  assert.strictEqual(devices.length, 1)
  assert.strictEqual(devices[0].volumes.length, 0)
})

console.log("\nLUKS")

test("a locked partition is encrypted, not mountable, and not unlocked", () => {
  const devices = api.parse(tree([disk({ children: [part({ fstype: "crypto_LUKS", label: null })] })]))
  const volume = devices[0].volumes[0]
  assert.strictEqual(volume.encrypted, true)
  assert.strictEqual(volume.unlocked, false)
  assert.strictEqual(api.isMountable(volume), false)
  assert.strictEqual(volume.path, "/dev/sdb1")
})

test("an unlocked partition mounts its mapper device, not the partition", () => {
  const devices = api.parse(tree([disk({
    children: [part({
      fstype: "crypto_LUKS", label: null,
      children: [{
        name: "luks-abc", path: "/dev/mapper/luks-abc", type: "crypt",
        fstype: "ext4", label: "VAULT", mountpoint: null,
        fsavail: 1000, fssize: 2000, fsused: 1000, children: []
      }]
    })]
  })]))
  const volume = devices[0].volumes[0]
  assert.strictEqual(volume.unlocked, true)
  assert.strictEqual(volume.title, "VAULT")
  assert.strictEqual(volume.fsPath, "/dev/mapper/luks-abc")
  assert.strictEqual(volume.path, "/dev/sdb1")
  assert.strictEqual(api.isMountable(volume), true)
})

console.log("\nmountability")

test("swap and raid members are never offered as mountable", () => {
  for (const fstype of ["swap", "LVM2_member", "linux_raid_member"]) {
    assert.strictEqual(api.isMountable({ fstype, mounted: false, encrypted: false }), false, fstype)
  }
})

test("an already-mounted volume is not mountable again", () => {
  assert.strictEqual(api.isMountable({ fstype: "ext4", mounted: true, encrypted: false }), false)
})

console.log("\nformatting")

test("formats sizes the way lsblk does", () => {
  assert.strictEqual(api.formatBytes(0), "")
  assert.strictEqual(api.formatBytes(512), "512 B")
  assert.strictEqual(api.formatBytes(1024 * 1024 * 1.5), "1.5 MB")
  assert.strictEqual(api.formatBytes(30784094208), "28.7 GB")
})

test("renames filesystems to what people call them", () => {
  assert.strictEqual(api.formatFsType("vfat"), "FAT32")
  assert.strictEqual(api.formatFsType("exfat"), "exFAT")
  assert.strictEqual(api.formatFsType("ntfs"), "NTFS")
  assert.strictEqual(api.formatFsType("ext4"), "EXT4")
  assert.strictEqual(api.formatFsType(null), "")
})

test("does not repeat the vendor when the model already carries it", () => {
  assert.strictEqual(api.deviceTitle({ vendor: "SanDisk", model: "SanDisk Ultra", name: "sdb" }), "SanDisk Ultra")
  assert.strictEqual(api.deviceTitle({ vendor: "Kingston", model: "DT 100", name: "sdb" }), "Kingston DT 100")
  assert.strictEqual(api.deviceTitle({ vendor: null, model: null, name: "sdb" }), "sdb")
})

test("strips the D-Bus wrapper off a udisks error", () => {
  const raw = "Error unmounting /dev/sdb1: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: Target is busy"
  assert.strictEqual(api.formatError(raw), "Target is busy")
  assert.strictEqual(api.formatError(""), "")
})

console.log("\npresentation")

test("summarises what is attached", () => {
  assert.strictEqual(api.summary([]), "No removable drives")
  const devices = api.parse(tree([disk({ children: [part({ mountpoint: "/run/media/x/A" }), part({ name: "sdb2", path: "/dev/sdb2" })] })]))
  assert.strictEqual(api.summary(devices), "1 drive · 1 mounted")
})

test("free space only counts once a volume is mounted", () => {
  const mounted = api.parse(tree([disk({ children: [part({ mountpoint: "/run/media/x/A", fsavail: 5368709120, fssize: 10737418240, fsused: 5368709120 })] })]))
  assert.ok(api.volumeMeta(mounted[0].volumes[0]).includes("5.0 GB free"))
  assert.strictEqual(api.usedFraction(mounted[0].volumes[0]), 0.5)

  const unmounted = api.parse(tree([disk({ children: [part({})] })]))
  assert.ok(api.volumeMeta(unmounted[0].volumes[0]).includes("Not mounted"))
  assert.strictEqual(api.usedFraction(unmounted[0].volumes[0]), 0)
})

test("builds one navigation row per device plus one per volume", () => {
  const devices = api.parse(tree([disk({ children: [part({}), part({ name: "sdb2", path: "/dev/sdb2" })] })]))
  const rows = api.navRows(devices)
  assert.deepStrictEqual(rows.map(r => r.kind), ["device", "volume", "volume"])
  assert.strictEqual(rows[2].volume, 1)
})

test("picks an icon that matches the kind of drive", () => {
  assert.strictEqual(api.deviceGlyph({ name: "sdb", tran: "usb" }), api.GLYPH_USB)
  assert.strictEqual(api.deviceGlyph({ name: "mmcblk0", tran: null }), api.GLYPH_SD)
  assert.strictEqual(api.deviceGlyph({ name: "sdc", tran: "sata" }), api.GLYPH_DISK)
})

test("every glyph is a single private-use codepoint", () => {
  for (const name of names.filter(n => n.startsWith("GLYPH_"))) {
    const glyph = api[name]
    assert.strictEqual([...glyph].length, 1, name + " should be one codepoint")
    assert.ok(glyph.codePointAt(0) >= 0xE000, name + " should be in the private use area")
  }
})

console.log("\nactivity")

const STAT_SDA = `==> /sys/block/sda/stat <==
      79        4     7904       89        0        0        0        0        0       60       89
==> /sys/block/sdb/stat <==
     100        0    10000      100      200        0    40000      300        3      500      600`

test("reads the kernel I/O counters for every attached drive", () => {
  const stats = api.parseBlockStats(STAT_SDA)
  assert.deepStrictEqual(Object.keys(stats), ["sda", "sdb"])
  assert.strictEqual(stats.sda.writeSectors, 0)
  assert.strictEqual(stats.sda.inFlight, 0)
  assert.strictEqual(stats.sdb.writeSectors, 40000)
  assert.strictEqual(stats.sdb.inFlight, 3)
})

test("survives a truncated or empty stat read", () => {
  assert.deepStrictEqual(api.parseBlockStats(""), {})
  assert.deepStrictEqual(api.parseBlockStats("==> /sys/block/sda/stat <==\n"), {})
  assert.deepStrictEqual(api.parseBlockStats("garbage"), {})
})

test("turns two samples into a write rate", () => {
  // 2048 sectors of 512 bytes in one second = 1 MB/s.
  assert.strictEqual(api.rateBetween(0, 2048, 1000), 1024 * 1024)
  assert.strictEqual(api.rateBetween(1000, 1000, 1000), 0)
})

test("a counter that went backwards means a new device, not negative speed", () => {
  // Unplug and replug: the kernel restarts the counters at zero.
  assert.strictEqual(api.rateBetween(50000, 12, 1000), 0)
})

test("the first sample of a drive reports no rate, having nothing to compare", () => {
  assert.strictEqual(api.rateBetween(null, 40000, 1000), 0)
  const built = api.buildActivity({}, api.parseBlockStats(STAT_SDA), 1000)
  assert.strictEqual(built.activity.sdb.writeRate, 0)
  assert.strictEqual(built.activity.sdb.writing, false)
})

test("in-flight requests count as busy even at zero throughput", () => {
  // The dangerous moment: the copy dialog has closed, the counters have
  // stopped moving, and the kernel is still draining its queue.
  const built = api.buildActivity({}, api.parseBlockStats(STAT_SDA), 1000)
  assert.strictEqual(built.activity.sdb.busy, true, "3 requests in flight is busy")
  assert.strictEqual(built.activity.sda.busy, false, "an idle drive is not busy")
})

test("a second sample reports the rate between them", () => {
  const first = api.buildActivity({}, api.parseBlockStats(STAT_SDA), 1000)
  const later = STAT_SDA.replace("      200        0    40000", "      200        0    42048")
  const second = api.buildActivity(first.samples, api.parseBlockStats(later), 2000)
  assert.strictEqual(second.activity.sdb.writeRate, 1024 * 1024)
  assert.strictEqual(second.activity.sdb.writing, true)
  assert.strictEqual(api.activityLabel(second.activity.sdb), "Writing 1.0 MB/s")
})

test("hides rates too small to be meaningful", () => {
  assert.strictEqual(api.formatRate(0), "")
  assert.strictEqual(api.formatRate(400), "")
  assert.strictEqual(api.formatRate(1024 * 1024 * 24), "24.0 MB/s")
})

test("labels a busy but idle-looking drive rather than saying nothing", () => {
  assert.strictEqual(api.activityLabel({ writeRate: 0, readRate: 0, inFlight: 2, busy: true }), "Busy")
  assert.strictEqual(api.activityLabel({ writeRate: 0, readRate: 0, inFlight: 0, busy: false }), "")
  assert.strictEqual(api.activityLabel(null), "")
})

test("a deferred eject waits for a run of quiet samples, not just one", () => {
  // A copy in progress dips to zero between bursts; firing on the first idle
  // sample would cut power mid-transfer.
  let ticks = 0
  let step = api.advanceQuiet(true, ticks, 2)
  assert.deepStrictEqual(step, { quietTicks: 0, run: false }, "busy resets the streak")

  step = api.advanceQuiet(false, step.quietTicks, 2)
  assert.deepStrictEqual(step, { quietTicks: 1, run: false }, "one quiet sample is not enough")

  step = api.advanceQuiet(false, step.quietTicks, 2)
  assert.deepStrictEqual(step, { quietTicks: 2, run: true }, "two in a row means finished")
})

test("a burst mid-wait sends the streak back to zero", () => {
  let step = api.advanceQuiet(false, 0, 2)
  assert.strictEqual(step.quietTicks, 1)
  step = api.advanceQuiet(true, step.quietTicks, 2)
  assert.strictEqual(step.quietTicks, 0, "the drive woke up again")
  assert.strictEqual(step.run, false)
})

console.log("\nblockers")

test("names the processes holding a mount", () => {
  const raw = "   4821 nautilus\n   5102 mpv\n"
  assert.deepStrictEqual(api.parseBlockers(raw), [
    { pid: 4821, name: "nautilus" },
    { pid: 5102, name: "mpv" }
  ])
  assert.strictEqual(api.describeBlockers(api.parseBlockers(raw)), "nautilus, mpv")
})

test("counts one program once, however many threads it holds open with", () => {
  const many = api.parseBlockers("1 nautilus\n2 nautilus\n3 nautilus\n")
  assert.strictEqual(api.describeBlockers(many), "nautilus")
})

test("summarises a long list instead of overflowing the row", () => {
  const many = api.parseBlockers("1 a\n2 b\n3 c\n4 d\n5 e\n")
  assert.strictEqual(api.describeBlockers(many), "a, b, c and 2 more")
  assert.strictEqual(api.describeBlockers([]), "")
})

console.log("\narrivals and removals")

const A = { path: "/dev/sda", title: "SanDisk", mountedCount: 1 }
const B = { path: "/dev/sdb", title: "Kingston", mountedCount: 0 }

test("spots a drive appearing and disappearing", () => {
  assert.deepStrictEqual(api.deviceDiff([A], [A, B]).added.map(d => d.path), ["/dev/sdb"])
  assert.deepStrictEqual(api.deviceDiff([A, B], [A]).removed.map(d => d.path), ["/dev/sdb"])
  const quiet = api.deviceDiff([A, B], [A, B])
  assert.strictEqual(quiet.added.length + quiet.removed.length, 0)
})

test("handles the first snapshot, when there is no previous list", () => {
  assert.deepStrictEqual(api.deviceDiff([], [A]).added.map(d => d.path), ["/dev/sda"])
  assert.deepStrictEqual(api.deviceDiff(undefined, [A]).added.map(d => d.path), ["/dev/sda"])
})

test("keeps the removed device object, so the warning can name it", () => {
  // The removal notification needs to know it was still mounted, which is
  // only knowable from the list we are throwing away.
  const removed = api.deviceDiff([A], []).removed[0]
  assert.strictEqual(removed.title, "SanDisk")
  assert.strictEqual(removed.mountedCount, 1)
})

test("describes a drive the way a notification should read", () => {
  const devices = api.parse(tree([disk({ children: [part({}), part({ name: "sdb2", path: "/dev/sdb2" })] })]))
  assert.strictEqual(api.connectedSummary(devices[0]), "28.7 GB · 2 volumes")
  const single = api.parse(tree([disk({ children: [part({})] })]))
  assert.strictEqual(api.connectedSummary(single[0]), "28.7 GB · 1 volume")
})

console.log("\nbar label")

const LABEL_DEVICES = api.parse(tree([disk({ children: [part({ mountpoint: "/run/media/x/A", fsavail: 21474836480 })] })]))

test("describes the drive rather than the fleet", () => {
  assert.strictEqual(api.barLabelText(LABEL_DEVICES, "name"), "USB SanDisk 3.2Gen1")
  assert.strictEqual(api.barLabelText(LABEL_DEVICES, "free"), "20.0 GB")
  assert.strictEqual(api.barLabelText(LABEL_DEVICES, "count"), "1")
  assert.strictEqual(api.barLabelText(LABEL_DEVICES, "none"), "")
  assert.strictEqual(api.barLabelText([], "name"), "")
})

test("counts the other drives instead of listing them", () => {
  const two = api.parse(tree([
    disk({ children: [part({ mountpoint: "/run/media/x/A", fsavail: 21474836480 })] }),
    disk({ name: "sdc", path: "/dev/sdc", model: "Kingston DT", children: [part({ name: "sdc1", path: "/dev/sdc1" })] })
  ]))
  assert.strictEqual(api.barLabelText(two, "name"), "USB SanDisk 3.2Gen1 +1")
  assert.strictEqual(api.barLabelText(two, "free"), "20.0 GB +1")
  assert.strictEqual(api.barLabelText(two, "count"), "2")
})

test("says nothing when no free figure is knowable", () => {
  // An unmounted drive, or a full read-only ISO, has no free space to report.
  const unmounted = api.parse(tree([disk({ children: [part({})] })]))
  assert.strictEqual(api.barLabelText(unmounted, "free"), "")
})

console.log("\ntrash")

test("knows both trash layouts in the spec", () => {
  assert.deepStrictEqual(api.trashCandidates("/run/media/x/STICK", "1000"),
    ["/run/media/x/STICK/.Trash-1000", "/run/media/x/STICK/.Trash/1000"])
  assert.deepStrictEqual(api.trashCandidates("", "1000"), [])
})

test("only accepts a trash path belonging to a live mount point", () => {
  const mounts = ["/run/media/x/STICK"]
  assert.strictEqual(api.isSafeTrashPath("/run/media/x/STICK/.Trash-1000", mounts, "1000"), true)
  assert.strictEqual(api.isSafeTrashPath("/run/media/x/STICK/.Trash/1000", mounts, "1000"), true)
})

test("refuses anything that is not exactly a candidate", () => {
  // The guard in front of `rm -rf`: no prefix matching, no globbing, no
  // traversal, and nothing belonging to a mount we are not tracking.
  const mounts = ["/run/media/x/STICK"]
  for (const evil of [
    "/",
    "/home/wian47",
    "/run/media/x/STICK",
    "/run/media/x/STICK/",
    "/run/media/x/STICK/.Trash-1000/..",
    "/run/media/x/STICK/.Trash-1000/../../..",
    "/run/media/x/OTHER/.Trash-1000",
    "/run/media/x/STICK/.Trash-999",
    "/run/media/x/STICK/Documents",
    ""
  ]) {
    assert.strictEqual(api.isSafeTrashPath(evil, mounts, "1000"), false, evil + " must be refused")
  }
  assert.strictEqual(api.isSafeTrashPath("/run/media/x/STICK/.Trash-1000", [], "1000"), false,
    "no mounts means nothing is safe")
})

test("reads du output and ignores its complaints", () => {
  const raw = "4096\t/run/media/x/STICK/.Trash-1000\n12\t/run/media/x/OTHER/.Trash-1000\n"
  assert.deepStrictEqual(api.parseSizes(raw), {
    "/run/media/x/STICK/.Trash-1000": 4096,
    "/run/media/x/OTHER/.Trash-1000": 12
  })
  assert.deepStrictEqual(api.parseSizes("du: cannot access ...: No such file or directory"), {})
  assert.deepStrictEqual(api.parseSizes(""), {})
})

console.log("\nper-drive memory")

test("keys a drive by something that survives replugging", () => {
  const withSerial = api.parse(tree([disk({ serial: "ABC123", children: [part({})] })]))[0]
  assert.strictEqual(api.driveKey(withSerial), "serial:ABC123")

  const noSerial = api.parse(tree([disk({ serial: null, children: [part({ uuid: "DEAD-BEEF" })] })]))[0]
  assert.strictEqual(api.driveKey(noSerial), "uuid:DEAD-BEEF")

  const neither = api.parse(tree([disk({ serial: null, children: [part({ uuid: null })] })]))[0]
  assert.ok(api.driveKey(neither).startsWith("model:"))
})

test("a nickname replaces the title but never loses the real name", () => {
  const devices = api.parse(tree([disk({ serial: "ABC123", children: [part({})] })]))
  const store = { version: 1, drives: { "serial:ABC123": { nickname: "Work backup" } } }
  api.applyStore(devices, store)
  assert.strictEqual(devices[0].title, "Work backup")
  assert.strictEqual(devices[0].nickname, "Work backup")
  assert.strictEqual(devices[0].deviceName, "USB SanDisk 3.2Gen1")
})

test("an unknown drive keeps its hardware name", () => {
  const devices = api.parse(tree([disk({ serial: "OTHER", children: [part({})] })]))
  api.applyStore(devices, { version: 1, drives: { "serial:ABC123": { nickname: "Work backup" } } })
  assert.strictEqual(devices[0].title, "USB SanDisk 3.2Gen1")
  assert.strictEqual(devices[0].nickname, "")
})

test("saving a setting leaves every other drive alone", () => {
  const device = api.parse(tree([disk({ serial: "ABC123", children: [part({})] })]))[0]
  const before = { version: 1, drives: { "serial:OTHER": { nickname: "Photos" } } }
  const after = api.withDriveSetting(before, device, "nickname", "Work backup")
  assert.strictEqual(after.drives["serial:OTHER"].nickname, "Photos")
  assert.strictEqual(after.drives["serial:ABC123"].nickname, "Work backup")
  assert.strictEqual(before.drives["serial:ABC123"], undefined, "the original store is not mutated")
})

test("clearing a nickname removes the entry rather than storing an empty one", () => {
  const device = api.parse(tree([disk({ serial: "ABC123", children: [part({})] })]))[0]
  const stored = api.withDriveSetting({ version: 1, drives: {} }, device, "nickname", "Work backup")
  const cleared = api.withDriveSetting(stored, device, "nickname", "")
  assert.deepStrictEqual(cleared.drives, {})
})

test("keeps a drive's other settings when one of them changes", () => {
  const device = api.parse(tree([disk({ serial: "ABC123", children: [part({})] })]))[0]
  let store = api.withDriveSetting({ version: 1, drives: {} }, device, "onConnect", "rsync -a /src /dst")
  store = api.withDriveSetting(store, device, "nickname", "Backup")
  assert.strictEqual(store.drives["serial:ABC123"].onConnect, "rsync -a /src /dst")
  assert.strictEqual(store.drives["serial:ABC123"].nickname, "Backup")
})

test("a corrupt or missing state file reads as empty, not as a crash", () => {
  assert.deepStrictEqual(api.parseStore("").drives, {})
  assert.deepStrictEqual(api.parseStore("{ not json").drives, {})
  assert.deepStrictEqual(api.parseStore("null").drives, {})
  assert.deepStrictEqual(api.parseStore('{"drives":{"serial:A":{"nickname":"X"}}}').drives, { "serial:A": { nickname: "X" } })
})

console.log("\nper-drive mount policy")

const POLICY_DRIVE = api.parse(tree([disk({ serial: "ABC123", children: [part({})] })]))[0]

function saved(fields) {
  return { version: 1, drives: { "serial:ABC123": fields } }
}

test("a drive with nothing saved follows the global open-after-mount setting", () => {
  assert.strictEqual(api.shouldOpenOnMount(saved({}), POLICY_DRIVE, true), true)
  assert.strictEqual(api.shouldOpenOnMount(saved({}), POLICY_DRIVE, false), false)
  assert.strictEqual(api.shouldOpenOnMount(null, POLICY_DRIVE, true), true)
  assert.strictEqual(api.shouldOpenOnMount(saved({}), null, true), true)
})

test("a drive told to open always opens, whatever the global setting says", () => {
  assert.strictEqual(api.shouldOpenOnMount(saved({ autoOpen: true }), POLICY_DRIVE, false), true)
})

test("a drive told not to open never opens, whatever the global setting says", () => {
  assert.strictEqual(api.shouldOpenOnMount(saved({ autoOpen: false }), POLICY_DRIVE, true), false)
})

test("an autoOpen nobody can read falls back to the global setting rather than guessing", () => {
  for (const typo of ["true", "yes", 1, 0, {}, []]) {
    assert.strictEqual(api.shouldOpenOnMount(saved({ autoOpen: typo }), POLICY_DRIVE, true), true,
      JSON.stringify(typo) + " should follow the global true")
    assert.strictEqual(api.shouldOpenOnMount(saved({ autoOpen: typo }), POLICY_DRIVE, false), false,
      JSON.stringify(typo) + " should follow the global false")
  }
})

test("a drive mounts writable unless it was asked not to", () => {
  assert.strictEqual(api.shouldMountReadOnly(saved({}), POLICY_DRIVE), false)
  assert.strictEqual(api.shouldMountReadOnly(saved({ readOnly: false }), POLICY_DRIVE), false)
  assert.strictEqual(api.shouldMountReadOnly(null, POLICY_DRIVE), false)
  assert.strictEqual(api.shouldMountReadOnly(saved({ readOnly: true }), null), false)
})

test("a drive marked read-only mounts read-only", () => {
  assert.strictEqual(api.shouldMountReadOnly(saved({ readOnly: true }), POLICY_DRIVE), true)
})

test("a readOnly nobody can read keeps the drive read-only rather than mounting it writable", () => {
  for (const typo of ["false", "no", 0, "", {}]) {
    assert.strictEqual(api.shouldMountReadOnly(saved({ readOnly: typo }), POLICY_DRIVE), true,
      JSON.stringify(typo) + " is not the word false, and an archive drive is not written to on a maybe")
  }
})

test("the state file is read through the same rules the mount is", () => {
  const store = api.parseStore('{"drives":{"serial:A":{"readOnly":"yes","autoOpen":"maybe","nickname":"Archive"}}}')
  assert.deepStrictEqual(store.drives["serial:A"], { nickname: "Archive", readOnly: true },
    "an unreadable readOnly stays read-only; an unreadable autoOpen goes back to the global setting")
})

test("a hand-edited boolean is kept exactly as it was written", () => {
  const store = api.parseStore('{"drives":{"serial:A":{"readOnly":false,"autoOpen":false}}}')
  assert.deepStrictEqual(store.drives["serial:A"], { readOnly: false, autoOpen: false })
})

test("an autoOpen written as null is the same as leaving it out", () => {
  const store = api.parseStore('{"drives":{"serial:A":{"autoOpen":null,"nickname":"X"}}}')
  assert.deepStrictEqual(store.drives["serial:A"], { nickname: "X" })
})

test("a drive record that is not a record at all is dropped, not carried", () => {
  const store = api.parseStore('{"drives":{"serial:A":"read-only please","serial:B":["x"],"serial:C":{"nickname":"Keep"}}}')
  assert.deepStrictEqual(store.drives, { "serial:C": { nickname: "Keep" } })
})

test("a record left with nothing in it does not linger in the file", () => {
  assert.deepStrictEqual(api.parseStore('{"drives":{"serial:A":{"autoOpen":"maybe"}}}').drives, {})
})

test("the open-after-mount button cycles follow, always, never, and back", () => {
  assert.strictEqual(api.nextAutoOpen(null), true)
  assert.strictEqual(api.nextAutoOpen(undefined), true)
  assert.strictEqual(api.nextAutoOpen(true), false)
  assert.strictEqual(api.nextAutoOpen(false), null)
  assert.strictEqual(api.nextAutoOpen("maybe"), true, "an unreadable value is already following the global setting")
})

console.log("\nphones and cameras")

// Shape of `gio mount -li` with a phone attached: gvfs reports the same
// device as a Drive and a Volume, and adds a Mount line once it is mounted.
const GIO_PHONE = `Drive(0): WD PC SN5000S
  Type: GProxyDrive (GProxyVolumeMonitorUDisks2)
  is_removable=0
  Volume(0): 755 GB Volume
    Type: GProxyVolume (GProxyVolumeMonitorUDisks2)
    uuid=3E30553F3054FF79
Drive(1): Pixel 7
  Type: GProxyDrive (GProxyVolumeMonitorMTP)
  Volume(0): Pixel 7
    Type: GProxyVolume (GProxyVolumeMonitorMTP)
    activation_root=mtp://Google_Pixel_7_1A2B3C/
    Mount(0): Pixel 7 -> mtp://Google_Pixel_7_1A2B3C/
      Type: GProxyShadowMount (GProxyVolumeMonitorMTP)`

test("finds a phone and ignores the internal disk", () => {
  const found = api.parseGioMounts(GIO_PHONE)
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].name, "Pixel 7")
  assert.strictEqual(found[0].uri, "mtp://Google_Pixel_7_1A2B3C/")
  assert.strictEqual(found[0].mounted, true)
  assert.strictEqual(found[0].kind, "phone")
})

test("reports an attached but unmounted phone", () => {
  const withoutMount = GIO_PHONE.split("\n").filter(l => !/Mount\(0\)|GProxyShadowMount/.test(l)).join("\n")
  const found = api.parseGioMounts(withoutMount)
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].mounted, false)
  assert.strictEqual(found[0].uri, "mtp://Google_Pixel_7_1A2B3C/")
})

test("recognises a camera as a camera", () => {
  const camera = `Drive(0): Canon EOS
  Type: GProxyDrive (GProxyVolumeMonitorGPhoto2)
  Volume(0): Canon EOS
    Type: GProxyVolume (GProxyVolumeMonitorGPhoto2)
    activation_root=gphoto2://usb%3A001%2C012/`
  const found = api.parseGioMounts(camera)
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].kind, "camera")
  assert.strictEqual(api.portableGlyph(found[0]), api.GLYPH_CAMERA)
  assert.strictEqual(api.portableGlyph({ kind: "phone" }), api.GLYPH_PHONE)
})

test("collapses the drive and volume gvfs reports for one phone", () => {
  const found = api.parseGioMounts(GIO_PHONE)
  assert.strictEqual(found.filter(e => e.uri === "mtp://Google_Pixel_7_1A2B3C/").length, 1)
})

test("catches a device by its URI even if the type line is unfamiliar", () => {
  // gvfs backend names have changed before; the mtp:// URI is the sturdier
  // signal, so either one alone is enough.
  const odd = `Volume(0): Some Phone
    Type: GProxyVolume (SomeFutureBackend)
    activation_root=mtp://Some_Phone_9/`
  const found = api.parseGioMounts(odd)
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].name, "Some Phone")
})

test("finds nothing in a listing that has no portable device", () => {
  const onlyDisks = GIO_PHONE.split("Drive(1)")[0]
  assert.deepStrictEqual(api.parseGioMounts(onlyDisks), [])
  assert.deepStrictEqual(api.parseGioMounts(""), [])
  assert.deepStrictEqual(api.parseGioMounts("nonsense"), [])
})

test("describes what the device actually gives you", () => {
  // PTP only ever exposes the camera roll, so saying "Files" would be a lie.
  assert.strictEqual(api.portableMeta({ access: "Photos", mounted: true }), "Photos · mounted")
  assert.strictEqual(api.portableMeta({ access: "Files", mounted: true }), "Files · mounted")
  assert.strictEqual(api.portableMeta({ access: "Photos", mounted: false }), "Photos · not mounted")
  assert.strictEqual(api.portableMeta(null), "")
})

// Captured verbatim from `gio mount -li` with an iPhone 05ac:12a8 attached.
// An iPhone speaks PTP, so gvfs files it under gphoto2 with camera icons —
// this is the case that made the naive "gphoto2 means camera" rule wrong.
const GIO_IPHONE = `Volume(0): iPhone
    Type: GProxyVolume (GProxyVolumeMonitorGPhoto2)
    ids:
     unix-device: '/dev/bus/usb/005/002'
    activation_root=gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/
    themed icons:  [camera-photo]
    symbolic themed icons:  [camera-photo-symbolic]  [camera-symbolic]
    can_mount=1
    should_automount=1
    Mount(0): iPhone -> gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/
      Type: GProxyShadowMount (GProxyVolumeMonitorGPhoto2)
      is_shadowed=0
  Mount(1): iPhone -> gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/
    Type: GDaemonMount`

test("reads a real iPhone the way gvfs actually reports it", () => {
  const found = api.parseGioMounts(GIO_IPHONE)
  assert.strictEqual(found.length, 1, "the shadow mount and daemon mount are one device")
  assert.strictEqual(found[0].name, "iPhone")
  assert.strictEqual(found[0].mounted, true)
  assert.strictEqual(found[0].uri, "gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/")
})

test("an iPhone is a phone, even though gvfs calls it a camera", () => {
  const iphone = api.parseGioMounts(GIO_IPHONE)[0]
  assert.strictEqual(iphone.kind, "phone", "the glyph should not be a camera")
  assert.strictEqual(iphone.access, "Photos", "but PTP still only reaches the camera roll")
  assert.strictEqual(api.portableGlyph(iphone), api.GLYPH_PHONE)
  assert.strictEqual(api.portableMeta(iphone), "Photos · mounted")
})

// A trusted iPhone publishes TWO gvfs volumes — afc for app documents and
// gphoto2 for the camera roll — and gio repeats both as top-level Mount lines
// after every block. Those trailing lines are why a mount must be matched to
// its volume by name: attributing them positionally gave the iPhone the afc
// URI and sent "browse" to the wrong place.
const GIO_IPHONE_TRUSTED = `Drive(0): WD PC SN5000S SDEPNSJ-1T00-1006
  Type: GProxyDrive (GProxyVolumeMonitorUDisks2)
  Volume(0): 755 GB Volume
    Type: GProxyVolume (GProxyVolumeMonitorUDisks2)
Volume(0): Documents on Wian
  Type: GProxyVolume (GProxyVolumeMonitorAfc)
  activation_root=afc://00008140-00086450119B801C:3/
  Mount(0): Documents on Wian -> afc://00008140-00086450119B801C:3/
    Type: GProxyShadowMount (GProxyVolumeMonitorAfc)
Volume(1): iPhone
  Type: GProxyVolume (GProxyVolumeMonitorGPhoto2)
  activation_root=gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/
  Mount(0): iPhone -> gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/
    Type: GProxyShadowMount (GProxyVolumeMonitorGPhoto2)
Mount(2): iPhone -> gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/
Mount(3): Documents on Wian -> afc://00008140-00086450119B801C:3/`

test("keeps a trusted iPhone's two mounts apart", () => {
  const found = api.parseGioMounts(GIO_IPHONE_TRUSTED)
  assert.strictEqual(found.length, 2, "app documents and the camera roll are separate")

  const documents = found.find(e => e.name === "Documents on Wian")
  const camera = found.find(e => e.name === "iPhone")

  assert.strictEqual(documents.uri, "afc://00008140-00086450119B801C:3/")
  assert.strictEqual(documents.access, "Files")
  assert.strictEqual(camera.uri, "gphoto2://Apple_Inc._iPhone_0000814000086450119B801C/",
    "a trailing afc Mount line must not steal the camera roll's URI")
  assert.strictEqual(camera.access, "Photos")
  assert.ok(found.every(e => e.mounted), "both are mounted")
})

test("a mount listed outside any block still marks its device mounted", () => {
  // The volume declares itself with no nested Mount line; only the trailing
  // top-level one says it is mounted.
  const detached = `Volume(0): Pixel 7
  Type: GProxyVolume (GProxyVolumeMonitorMTP)
  activation_root=mtp://Google_Pixel_7_1A2B3C/
Mount(0): Pixel 7 -> mtp://Google_Pixel_7_1A2B3C/`
  const found = api.parseGioMounts(detached)
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].mounted, true)
  assert.strictEqual(found[0].uri, "mtp://Google_Pixel_7_1A2B3C/")
})

// Captured verbatim from a Samsung Galaxy over MTP. Note the last line: gvfs
// names the daemon mount after the backend ("mtp"), not after the device, so
// matching mounts to volumes by name alone would miss it.
const GIO_ANDROID = `Volume(0): SAMSUNG Android
  Type: GProxyVolume (GProxyVolumeMonitorMTP)
  ids:
   unix-device: '/dev/bus/usb/005/006'
  activation_root=mtp://SAMSUNG_SAMSUNG_Android_R5GL62TXRAT/
  themed icons:  [multimedia-player]
  can_mount=1
  should_automount=1
  Mount(0): SAMSUNG Android -> mtp://SAMSUNG_SAMSUNG_Android_R5GL62TXRAT/
    Type: GProxyShadowMount (GProxyVolumeMonitorMTP)
    is_shadowed=0
Mount(1): mtp -> mtp://SAMSUNG_SAMSUNG_Android_R5GL62TXRAT/
  Type: GDaemonMount`

test("reads an Android phone over MTP", () => {
  const found = api.parseGioMounts(GIO_ANDROID)
  assert.strictEqual(found.length, 1, "the shadow mount and daemon mount are one device")
  assert.strictEqual(found[0].name, "SAMSUNG Android")
  assert.strictEqual(found[0].uri, "mtp://SAMSUNG_SAMSUNG_Android_R5GL62TXRAT/")
  assert.strictEqual(found[0].mounted, true)
  assert.strictEqual(found[0].access, "Files", "MTP reaches more than the camera roll")
  assert.strictEqual(found[0].kind, "phone")
})

test("a mount named after its backend still counts, matched by URI", () => {
  // Only the top-level "Mount(1): mtp -> ..." says this is mounted, and its
  // name is the backend rather than the device.
  const onlyDaemonMount = GIO_ANDROID.split("\n")
    .filter(l => !/Mount\(0\)|GProxyShadowMount|is_shadowed/.test(l))
    .join("\n")
  const found = api.parseGioMounts(onlyDaemonMount)
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].mounted, true, "same URI means the same device")
})

test("a mount for a different device does not mark this one mounted", () => {
  const other = `Volume(0): SAMSUNG Android
  Type: GProxyVolume (GProxyVolumeMonitorMTP)
  activation_root=mtp://SAMSUNG_SAMSUNG_Android_R5GL62TXRAT/
Mount(1): mtp -> mtp://SOME_OTHER_PHONE/`
  assert.strictEqual(api.parseGioMounts(other)[0].mounted, false)
})

test("a device URI reaches gio byte-exact, like any other path", () => {
  // The URI is an argument to `gio mount` and `gio open`, so normalising it
  // would address a different device — the same mistake as the mount points.
  const spaced = `Volume(0): Odd Phone
  Type: GProxyVolume (GProxyVolumeMonitorMTP)
  activation_root=mtp://TWO__UNDERSCORES/`
  const found = api.parseGioMounts(spaced)
  assert.strictEqual(found[0].uri, "mtp://TWO__UNDERSCORES/")
})

test("an actual camera is still a camera", () => {
  const canon = api.parseGioMounts(`Volume(0): Canon EOS
    Type: GProxyVolume (GProxyVolumeMonitorGPhoto2)
    activation_root=gphoto2://Canon_EOS_1234/`)[0]
  assert.strictEqual(canon.kind, "camera")
  assert.strictEqual(canon.access, "Photos")
})

test("gives phones their own navigation rows after the drives", () => {
  const devices = api.parse(tree([disk({ children: [part({})] })]))
  const rows = api.navRows(devices, [{ name: "Pixel 7" }])
  assert.deepStrictEqual(rows.map(r => r.kind), ["device", "volume", "portable"])
  assert.strictEqual(rows[2].portable, 0)
  assert.deepStrictEqual(api.navRows(devices).map(r => r.kind), ["device", "volume"])
  assert.deepStrictEqual(api.navRows([], [{ name: "Pixel 7" }]).map(r => r.kind), ["portable"])
})

console.log("\nbackend availability")

// Real output shape from the probe: gvfs advertises its backends as
// /usr/share/gvfs/mounts/<scheme>.mount, and sysfs reports each USB device's
// vendor plus every interface class it exposes.
const PROBE_NO_AFC = [
  "backend mtp", "backend smb", "backend trash",
  "usb 04f2,0e,0e,0e,0e,fe HP True Vision FHD Camera",
  "usb 0781,08  SanDisk 3.2Gen1"
].join("\n")

test("reads which backends gvfs has and what is on the bus", () => {
  const support = api.parseSupport(PROBE_NO_AFC)
  assert.strictEqual(support.backends.mtp, true)
  assert.strictEqual(support.backends.afc, undefined)
  assert.strictEqual(support.devices.length, 2)
  assert.strictEqual(support.devices[0].vendor, "04f2")
  assert.deepStrictEqual(support.devices[0].classes, ["0e", "0e", "0e", "0e", "fe"])
  assert.strictEqual(support.devices[1].name, "SanDisk 3.2Gen1")
})

test("says nothing when nothing needs saying", () => {
  // A webcam and a USB stick are not phones; neither should raise a hint.
  assert.strictEqual(api.supportHint(api.parseSupport(PROBE_NO_AFC)), null)
  assert.strictEqual(api.supportHint(null), null)
  assert.strictEqual(api.supportHint(api.parseSupport("")), null)
})

test("explains an iPhone that Linux cannot reach yet", () => {
  const probe = PROBE_NO_AFC + "\nusb 05ac,06,ff,ff iPhone"
  const hint = api.supportHint(api.parseSupport(probe))
  assert.ok(hint, "an Apple device with no afc backend should raise a hint")
  assert.ok(hint.text.includes("iPhone"))
  assert.strictEqual(hint.packages, "usbmuxd gvfs-afc gvfs-gphoto2")
})

test("stops explaining once the backend is installed", () => {
  const probe = PROBE_NO_AFC + "\nbackend afc\nusb 05ac,06,ff,ff iPhone"
  assert.strictEqual(api.supportHint(api.parseSupport(probe)), null)
})

test("names an unnamed device generically rather than blankly", () => {
  const hint = api.supportHint(api.parseSupport("backend mtp\nusb 05ac,06 "))
  assert.ok(hint.text.startsWith("An Apple device"))
})

test("flags an imaging device when no backend can read it", () => {
  const camera = "backend smb\nusb 04a9,06 Canon EOS"
  const hint = api.supportHint(api.parseSupport(camera))
  assert.ok(hint.text.includes("Canon EOS"))
  assert.strictEqual(hint.packages, "gvfs-gphoto2")

  // gvfs-mtp can already read many cameras, so its presence is enough.
  assert.strictEqual(api.supportHint(api.parseSupport("backend mtp\nusb 04a9,06 Canon EOS")), null)
})

test("does not mistake a webcam for a camera it should mount", () => {
  // A UVC webcam is interface class 0e, not 06 — mounting it is meaningless.
  assert.strictEqual(api.supportHint(api.parseSupport("backend smb\nusb 04f2,0e Webcam")), null)
})

console.log("\nhostile device names")

// A QML Text defaults to Text.AutoText and promotes markup-looking strings to
// rich text, which Qt renders with working <img> loads. Drive labels, vendor
// strings and phone names come from the device, not the user, so a stick can
// be formatted with a label that phones home the moment it is plugged in.
const BEACON = '<img src="http://attacker.example/beacon.png">'

test("strips what would make Qt treat a label as rich text", () => {
  assert.ok(!api.plain(BEACON).includes("<"), "no opening angle bracket survives")
  assert.ok(!api.plain(BEACON).includes(">"), "no closing angle bracket survives")
  assert.strictEqual(api.plain("<b>Backup</b>"), "bBackup/b")
  assert.strictEqual(api.plain(""), "")
  assert.strictEqual(api.plain(null), "")
})

test("leaves an ordinary label untouched", () => {
  assert.strictEqual(api.plain("Work backup"), "Work backup")
  assert.strictEqual(api.plain("OMARCHY_202608"), "OMARCHY_202608")
  assert.strictEqual(api.plain("Réservé (2024)"), "Réservé (2024)")
})

test("sanitises the bar label, which qs.Ui renders with a Text we cannot pin", () => {
  const devices = api.parse(tree([disk({ model: BEACON, vendor: null, children: [part({})] })]))
  const label = api.barLabelText(devices, "name")
  assert.ok(!label.includes("<") && !label.includes(">"), "got: " + label)
})

test("sanitises what a notification would carry", () => {
  // Omarchy renders a notification body as StyledText and its summary with the
  // default AutoText, and strips <img> from the body only — so the drive name
  // going into the summary has to be clean before it leaves here.
  const devices = api.parse(tree([disk({ model: BEACON, vendor: null, children: [part({})] })]))
  const headline = api.plain(devices[0].title + " connected")
  assert.ok(!headline.includes("<") && !headline.includes(">"), "got: " + headline)
  assert.ok(headline.endsWith(" connected"), "the rest of the sentence survives")
})

test("quotes a hostile mount point so it cannot break out of a shell command", () => {
  // A mount point carries the filesystem label, so a stick can be formatted to
  // put shell metacharacters into the path that unmount and open are built
  // from. The quoting has to survive that, not the sanitiser — the path itself
  // must stay exact.
  const evil = "/run/media/x/a'; touch /tmp/PWNED; #"
  const quoted = api.shellQuote(evil)
  assert.strictEqual(quoted, "'/run/media/x/a'\\''; touch /tmp/PWNED; #'")
  assert.ok(!quoted.includes("; touch /tmp/PWNED; #'" + '"'), "no unquoted tail")

  // Round-trip: what a POSIX shell would parse back out of the quoted form.
  const unquoted = quoted.slice(1, -1).split("'\\''").join("'")
  assert.strictEqual(unquoted, evil, "the shell sees the original path, verbatim")
})

test("quotes the empty and null cases without producing bare quotes", () => {
  assert.strictEqual(api.shellQuote(""), "''")
  assert.strictEqual(api.shellQuote(null), "''")
  assert.strictEqual(api.shellQuote("/run/media/x/PLAIN"), "'/run/media/x/PLAIN'")
})

test("quotes hostile device labels and mountpoints with single quotes, double quotes, and newlines", () => {
  // Removable filesystems control their volume labels and udisks mountpoints.
  // A label with single quotes or newlines must never break out of shell quoting
  // when invoked by Speed Test, Scrub, Trim, Recovery, or Format.
  const hostileMounts = [
    "/run/media/user/Flash'Drive",
    "/run/media/user/Drive\nWith\nNewlines",
    "/run/media/user/Don't Stop\nNow",
    "/run/media/user/USB'$(reboot)'",
    "/run/media/user/My 'Favorite' Drive\n2026",
    "/run/media/user/a'; rm -rf /; echo 'pwned"
  ]

  for (const mountpoint of hostileMounts) {
    const quoted = api.shellQuote(mountpoint)
    // Always wrapped in POSIX single quotes
    assert.ok(quoted.startsWith("'") && quoted.endsWith("'"))
    // In POSIX shell, no literal unescaped single quote exists inside the single quotes
    const inner = quoted.slice(1, -1)
    const segments = inner.split("'\\''")
    for (const segment of segments) {
      assert.ok(!segment.includes("'"), `segment still contained unescaped single quote: ${segment}`)
    }
    // Round-trip verification: what a POSIX shell produces when unquoting
    const unquoted = segments.join("'")
    assert.strictEqual(unquoted, mountpoint, "POSIX shell unquotes back to exact original path")
  }
})

test("device with hostile label containing quotes and newlines parses with exact mountpoint", () => {
  const hostileLabel = "Jane's\nBackup"
  const hostileMount = `/run/media/user/${hostileLabel}`
  const parsed = api.parse(tree([disk({
    children: [part({ label: hostileLabel, mountpoint: hostileMount })]
  })]))
  assert.strictEqual(parsed[0].volumes[0].mountpoint, hostileMount)
  assert.strictEqual(api.shellQuote(parsed[0].volumes[0].mountpoint), `'/run/media/user/Jane'\\''s\nBackup'`)
})

test("keeps paths byte-exact, since commands are built from them", () => {
  // Sanitising is for display only. A mount point containing an angle bracket
  // is legal on Linux, and mangling it would unmount or open the wrong thing.
  const devices = api.parse(tree([disk({
    children: [part({ label: "odd", mountpoint: "/run/media/x/we<ird" })]
  })]))
  assert.strictEqual(devices[0].volumes[0].mountpoint, "/run/media/x/we<ird")
})

// Reported by @ryanrhughes: clean() collapsed runs of whitespace, and paths
// went through it. A label with two spaces therefore produced a mount point
// the plugin believed in but the filesystem did not — and because the guard
// validated the same normalised string it deleted, it approved recursively
// removing a path belonging to something else.
const DOUBLE_SPACE_MOUNT = "/run/media/wian47/MY  BACKUP"

test("a mount point with repeated whitespace is not normalised", () => {
  const devices = api.parse(tree([disk({
    children: [part({ label: "MY  BACKUP", mountpoint: DOUBLE_SPACE_MOUNT })]
  })]))
  assert.strictEqual(devices[0].volumes[0].mountpoint, DOUBLE_SPACE_MOUNT)
})

test("preserves leading, trailing and tab whitespace in a path", () => {
  for (const mount of ["/run/media/x/trailing ", "/run/media/x/tab\there", "/run/media/x/  two"]) {
    const devices = api.parse(tree([disk({ children: [part({ mountpoint: mount })] })]))
    assert.strictEqual(devices[0].volumes[0].mountpoint, mount, JSON.stringify(mount))
  }
})

test("the trash guard refuses a normalised near-miss of a real mount point", () => {
  const mounts = [DOUBLE_SPACE_MOUNT]
  assert.strictEqual(api.isSafeTrashPath(DOUBLE_SPACE_MOUNT + "/.Trash-1000", mounts, "1000"), true,
    "the real path is still accepted")
  assert.strictEqual(api.isSafeTrashPath("/run/media/wian47/MY BACKUP/.Trash-1000", mounts, "1000"), false,
    "one space instead of two is a different drive and must be refused")
})

test("trash candidates are built from the exact mount point", () => {
  const [first, second] = api.trashCandidates(DOUBLE_SPACE_MOUNT, "1000")
  assert.strictEqual(first, DOUBLE_SPACE_MOUNT + "/.Trash-1000")
  assert.strictEqual(second, DOUBLE_SPACE_MOUNT + "/.Trash/1000")
})

test("du output keys keep whitespace, including a trailing space", () => {
  const raw = "4096\t/run/media/x/MY  BACKUP/.Trash-1000\n512\t/run/media/x/trailing /.Trash-1000\n"
  const sizes = api.parseSizes(raw)
  assert.strictEqual(sizes["/run/media/x/MY  BACKUP/.Trash-1000"], 4096)
  assert.strictEqual(sizes["/run/media/x/trailing /.Trash-1000"], 512)
})

test("a serial with odd spacing still keys the same drive every time", () => {
  const devices = api.parse(tree([disk({ serial: "AB  12", children: [part({})] })]))
  assert.strictEqual(api.driveKey(devices[0]), "serial:AB  12")
})

console.log("\nvolume labels")

// A volume as the panel hands one to these, rather than a whole lsblk tree:
// what they need is the filesystem type and whether it is readable yet.
function volume(overrides) {
  return Object.assign({
    fsPath: "/dev/sdb1", label: "STICK", title: "STICK",
    fstype: "vfat", fstypeLabel: "FAT32",
    mounted: false, encrypted: false, unlocked: false
  }, overrides)
}

test("each filesystem carries its own label ceiling", () => {
  assert.strictEqual(api.labelLimit("vfat"), 11)
  assert.strictEqual(api.labelLimit("exfat"), 11)
  assert.strictEqual(api.labelLimit("ext4"), 16)
  assert.strictEqual(api.labelLimit("xfs"), 12)
  assert.strictEqual(api.labelLimit("ntfs"), 128)
  assert.strictEqual(api.labelLimit("btrfs"), 256)
})

test("a filesystem with no tool to write its label cannot be renamed", () => {
  assert.strictEqual(api.labelLimit("hfsplus"), 0)
  assert.strictEqual(api.canRelabel(volume({ fstype: "hfsplus", fstypeLabel: "HFS+" })), false)
  assert.strictEqual(api.canRelabel(volume({ fstype: "" })), false)
  assert.strictEqual(api.canRelabel(null), false)
})

test("a locked LUKS volume has no filesystem to rename yet", () => {
  assert.strictEqual(api.canRelabel(volume({ fstype: "ext4", encrypted: true, unlocked: false })), false)
  assert.strictEqual(api.canRelabel(volume({ fstype: "ext4", encrypted: true, unlocked: true })), true)
})

test("a name over the limit is refused, and says by how much", () => {
  const result = api.validateLabel(volume({}), "WAYTOOLONGLABEL")
  assert.strictEqual(result.ok, false)
  assert.match(result.message, /FAT32 labels are at most 11 characters/)
  assert.match(result.message, /that is 4 too many/)
})

test("a name exactly at the limit is accepted", () => {
  assert.strictEqual(api.validateLabel(volume({}), "ELEVENCHARS").ok, true)
  assert.strictEqual(api.validateLabel(volume({ fstype: "ext4", fstypeLabel: "EXT4" }), "SIXTEEN CHARSXX").ok, true)
})

test("FAT32 refuses the DOS reserved characters, one at a time", () => {
  for (const bad of ['"', "*", "/", ":", "<", ">", "?", "\\", "|"]) {
    const result = api.validateLabel(volume({}), "MY" + bad + "DISK")
    assert.strictEqual(result.ok, false, "expected " + bad + " to be refused")
    assert.match(result.message, /cannot contain/)
  }
})

test("those characters are only FAT32's problem", () => {
  assert.strictEqual(api.validateLabel(volume({ fstype: "ext4", fstypeLabel: "EXT4" }), "my:disk").ok, true)
})

test("an empty name is a real answer — it clears the label", () => {
  const result = api.validateLabel(volume({}), "   ")
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.label, "")
})

test("a name is trimmed at the ends but keeps its interior spacing", () => {
  const result = api.validateLabel(volume({ fstype: "ext4", fstypeLabel: "EXT4" }), "  MY  DISK  ")
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.label, "MY  DISK",
    "clean() would collapse the double space into a different name than the one on screen")
})

test("the length that counts is the trimmed one", () => {
  assert.strictEqual(api.validateLabel(volume({}), "  ELEVENCHARS  ").ok, true)
  assert.strictEqual(api.labelRemaining(volume({}), "  ELEVENCHARS  "), 0)
})

test("the counter goes negative once the name is too long", () => {
  assert.strictEqual(api.labelRemaining(volume({}), ""), 11)
  assert.strictEqual(api.labelRemaining(volume({}), "STICK"), 6)
  assert.strictEqual(api.labelRemaining(volume({}), "WAYTOOLONGLABEL"), -4)
})

test("a filesystem we cannot label is refused rather than validated", () => {
  const result = api.validateLabel(volume({ fstype: "hfsplus", fstypeLabel: "HFS+" }), "NAME")
  assert.strictEqual(result.ok, false)
  assert.match(result.message, /HFS\+ labels cannot be changed/)
})

console.log("\nchecking and repair")

const CAPS = api.parseFsCapabilities([
  'CanCheck vfat (bs) true ""',
  'CanRepair vfat (bs) true ""',
  'CanCheck ntfs (bs) false "ntfsfix"',
  'CanRepair ntfs (bs) false "ntfsfix"',
  "CanCheck nilfs2",
  "CanRepair nilfs2"
].join("\n"))

test("udisks answering yes is read as yes", () => {
  assert.deepStrictEqual(CAPS.check.vfat, { supported: true, available: true, missing: "" })
  assert.strictEqual(api.canCheck(CAPS, volume({ fstype: "vfat" })), true)
  assert.strictEqual(api.canRepair(CAPS, volume({ fstype: "vfat" })), true)
})

test("udisks answering no also names the tool it went looking for", () => {
  assert.deepStrictEqual(CAPS.check.ntfs, { supported: true, available: false, missing: "ntfsfix" })
  assert.strictEqual(api.canCheck(CAPS, volume({ fstype: "ntfs" })), false)
})

test("a filesystem udisks refuses outright answers with nothing at all", () => {
  assert.deepStrictEqual(CAPS.check.nilfs2, { supported: false, available: false, missing: "" })
  assert.strictEqual(api.canCheck(CAPS, volume({ fstype: "nilfs2" })), false)
})

test("a filesystem never probed is not assumed checkable", () => {
  assert.strictEqual(api.canCheck(CAPS, volume({ fstype: "ext4" })), false)
  assert.strictEqual(api.canCheck({ check: {}, repair: {} }, volume({ fstype: "vfat" })), false)
})

test("a locked LUKS volume is never offered a check", () => {
  const locked = volume({ fstype: "vfat", encrypted: true, unlocked: false })
  assert.strictEqual(api.canCheck(CAPS, locked), false)
  assert.strictEqual(api.canRepair(CAPS, locked), false)
})

test("a missing tool becomes a package to install", () => {
  const hint = api.checkHint(CAPS, volume({ fstype: "ntfs", fstypeLabel: "NTFS" }))
  assert.strictEqual(hint.packages, "ntfs-3g")
  assert.match(hint.text, /Checking NTFS needs ntfsfix/)
})

test("nothing is hinted when the check is already available", () => {
  assert.strictEqual(api.checkHint(CAPS, volume({ fstype: "vfat" })), null)
})

test("a filesystem udisks will never check offers no package to install", () => {
  const hint = api.checkHint(CAPS, volume({ fstype: "nilfs2", fstypeLabel: "NILFS2" }))
  assert.strictEqual(hint.packages, "", "there is nothing to install that would help")
  assert.match(hint.text, /cannot check/)
})

test("only the filesystem types actually attached are probed", () => {
  const devices = api.parse(tree([
    disk({ children: [part({ fstype: "vfat" }), part({ name: "sdb2", path: "/dev/sdb2", fstype: "ext4" })] }),
    disk({ name: "sdc", path: "/dev/sdc", children: [part({ name: "sdc1", path: "/dev/sdc1", fstype: "vfat" })] })
  ]))
  assert.deepStrictEqual(api.fsTypesPresent(devices), ["ext4", "vfat"],
    "sorted and deduplicated, because this list is also the signature that decides whether to probe again")
})

test("a locked LUKS partition contributes no filesystem to probe for", () => {
  const devices = api.parse(tree([disk({ children: [part({ fstype: "crypto_LUKS", label: null })] })]))
  assert.deepStrictEqual(api.fsTypesPresent(devices), [])
})

test("the verdict is read off stdout, because a bad filesystem still exits 0", () => {
  assert.strictEqual(api.parseFsVerdict("b true\n"), true)
  assert.strictEqual(api.parseFsVerdict("b false\n"), false)
})

test("an answer we cannot read is not quietly taken for a healthy one", () => {
  for (const raw of ["", "\n", "true", "b maybe", "Call failed: something"]) {
    assert.strictEqual(api.parseFsVerdict(raw), null, JSON.stringify(raw))
  }
})

test("each verdict is described without overstating it", () => {
  const v = volume({ title: "BACKUP" })
  assert.strictEqual(api.describeCheck(v, true), "No errors found on BACKUP")
  assert.strictEqual(api.describeCheck(v, false), "Errors found on BACKUP")
  assert.match(api.describeCheck(v, null), /Could not tell/)
  assert.strictEqual(api.describeRepair(v, true), "Repaired BACKUP")
  assert.match(api.describeRepair(v, false), /could not be fully repaired/)
})

test("busctl's failures read as sentences, not as call plumbing", () => {
  assert.strictEqual(
    api.formatError("Call failed: Label for VFAT filesystem must be at most 11 characters long."),
    "Label for VFAT filesystem must be at most 11 characters long.")
  assert.strictEqual(
    api.formatError("Call failed: Cannot check filesystem on /dev/sdb1 if mounted"),
    "Cannot check filesystem on /dev/sdb1 if mounted")
})

test("udisksctl's own error shape still survives the extra strip", () => {
  assert.strictEqual(
    api.formatError("Error unmounting: GDBus.Error:org.freedesktop.UDisks2.Error.DeviceBusy: Target is busy"),
    "Target is busy")
})

console.log("\nwhat the install hint promises")

const APPLE_SUPPORT = api.parseSupport("backend mtp\nusb 05ac,06,ff iPhone\n")

test("the caption names every package the button installs", () => {
  const hint = api.supportHint(APPLE_SUPPORT)
  const named = hint.detail.split(/,\s*|\s+and\s+/).filter(Boolean).sort()
  const installed = hint.packages.split(" ").filter(Boolean).sort()
  assert.deepStrictEqual(named, installed,
    "the caption drifted from the package list once and promised two of three")
})

test("the sentence counts every package the button installs", () => {
  const hint = api.supportHint(APPLE_SUPPORT)
  assert.match(hint.text, /needs three more packages/)
  assert.strictEqual(hint.detail, "usbmuxd, gvfs-afc and gvfs-gphoto2")
})

test("a single package is described in the singular", () => {
  const camera = api.supportHint(api.parseSupport("usb 04a9,06 Canon\n"))
  assert.strictEqual(camera.detail, "gvfs-gphoto2")
  assert.strictEqual(api.describePackages("gvfs-gphoto2").phrase, "one more package")
})

test("counting is spelled out up to six and falls back to digits", () => {
  assert.strictEqual(api.describePackages("a b").phrase, "two more packages")
  assert.strictEqual(api.describePackages("a b c d e f").phrase, "six more packages")
  assert.strictEqual(api.describePackages("a b c d e f g").phrase, "7 more packages")
})

test("odd spacing in a package list does not become an empty name", () => {
  assert.deepStrictEqual(api.packageList("  usbmuxd   gvfs-afc  "), ["usbmuxd", "gvfs-afc"])
  assert.strictEqual(api.describePackages("").detail, "")
  assert.strictEqual(api.describePackages("").count, 0)
})

test("only the Apple hint asks for a reconnect", () => {
  assert.strictEqual(api.supportHint(APPLE_SUPPORT).reconnect, true,
    "usbmuxd is udev-activated, so it does not start until the cable moves")
  assert.strictEqual(api.supportHint(api.parseSupport("usb 04a9,06 Canon\n")).reconnect, false)
})

console.log("\nrepair authorisation")

const CHECKED = { fsPath: "/dev/sdb1", uuid: "1234-ABCD", verdict: false }
const SAME = { fsPath: "/dev/sdb1", uuid: "1234-ABCD" }

test("a repair is authorised for the filesystem that failed its check", () => {
  assert.strictEqual(api.repairAuthorised(CHECKED, SAME), true)
})

test("swapping the drive for another on the same /dev node retracts it", () => {
  const replacement = { fsPath: "/dev/sdb1", uuid: "9999-FFFF" }
  assert.strictEqual(api.repairAuthorised(CHECKED, replacement), false,
    "the kernel reuses /dev/sdb1, so the path alone would have repaired a drive nobody checked")
})

test("the same filesystem on a different node is not repaired either", () => {
  const moved = { fsPath: "/dev/sdc1", uuid: "1234-ABCD" }
  assert.strictEqual(api.repairAuthorised(CHECKED, moved), false,
    "re-check it where it is now rather than acting on a stale pairing")
})

test("a filesystem with no UUID cannot be identified again, so it is refused", () => {
  assert.strictEqual(api.repairAuthorised({ fsPath: "/dev/sdb1", uuid: "", verdict: false },
                                          { fsPath: "/dev/sdb1", uuid: "" }), false)
  assert.strictEqual(api.repairAuthorised(CHECKED, { fsPath: "/dev/sdb1", uuid: "" }), false)
})

test("only a check that actually failed authorises anything", () => {
  for (const verdict of [true, null, undefined]) {
    assert.strictEqual(api.repairAuthorised({ ...CHECKED, verdict }, SAME), false, String(verdict))
  }
})

test("nothing checked authorises nothing", () => {
  assert.strictEqual(api.repairAuthorised({ fsPath: "", uuid: "", verdict: false }, SAME), false)
  assert.strictEqual(api.repairAuthorised(null, SAME), false)
  assert.strictEqual(api.repairAuthorised(CHECKED, null), false)
})

console.log("\nformatting a volume")

// What udisks answered on the target machine, off the same probe that asks
// about fsck: the supported list arrives beside CanCheck and CanRepair.
const FORMAT_CAPS = api.parseFsCapabilities([
  'Supported as 12 "ext2" "ext3" "ext4" "xfs" "vfat" "ntfs" "f2fs" "nilfs2" "exfat" "btrfs" "udf" "swap"',
  'CanCheck vfat (bs) true ""'
].join("\n"))

function stick(overrides) {
  return api.parse(tree([disk({ serial: "ABC123", children: [part(overrides || {})] })]))[0]
}

function plan(overrides) {
  return Object.assign({ fsPath: "/dev/sdb1", fstype: "exfat", label: "PHOTOS", quick: true }, overrides)
}

const FORMAT_DRIVE = stick({})
const FORMAT_VOLUME = FORMAT_DRIVE.volumes[0]

test("the supported list comes off the probe rather than out of this file", () => {
  assert.deepStrictEqual(FORMAT_CAPS.format,
    ["ext2", "ext3", "ext4", "xfs", "vfat", "ntfs", "f2fs", "nilfs2", "exfat", "btrfs", "udf", "swap"])
  assert.strictEqual(FORMAT_CAPS.check.vfat.available, true, "the fsck answers still parse alongside it")
})

test("offers the filesystems worth putting on a stick, in a stable order", () => {
  assert.deepStrictEqual(api.formatTypes(FORMAT_CAPS), ["exfat", "vfat", "ntfs", "ext4", "btrfs"])
})

test("never offers swap or a raid member, whatever udisks says it can create", () => {
  const offered = api.formatTypes(api.parseFsCapabilities(
    'Supported as 3 "swap" "linux_raid_member" "exfat"'))
  assert.deepStrictEqual(offered, ["exfat"])
})

test("a type udisks did not name is not offered either", () => {
  assert.deepStrictEqual(api.formatTypes(api.parseFsCapabilities('Supported as 2 "ext4" "vfat"')),
    ["vfat", "ext4"])
})

test("nothing is offered until udisks has said what it can create", () => {
  assert.deepStrictEqual(api.formatTypes(api.parseFsCapabilities("")), [])
  assert.deepStrictEqual(api.formatTypes({}), [])
  assert.deepStrictEqual(api.formatTypes(null), [])
})

test("the system-mount rule reads a built drive as well as an lsblk node", () => {
  assert.strictEqual(api.holdsSystemMount({ name: "sdb", volumes: [{ mountpoint: "/home" }] }), true)
  assert.strictEqual(api.holdsSystemMount({ name: "sdb", volumes: [{ mountpoint: "/run/media/x/A" }] }), false)
})

test("a drive holding a system mount is refused before anything else about it", () => {
  const device = {
    name: "sdb", path: "/dev/sdb", volumes: [
      { fsPath: "/dev/sdb1", name: "sdb1", title: "DATA", mounted: false, mountpoint: "" },
      { fsPath: "/dev/sdb2", name: "sdb2", title: "root", mounted: true, mountpoint: "/" }
    ]
  }
  assert.match(api.canFormat(FORMAT_CAPS, device.volumes[0], device), /system mount/,
    "the unmounted partition beside / is on the disk running the machine")
})

test("a volume mounted at a system path is refused as one", () => {
  const volume = { fsPath: "/dev/sdb1", name: "sdb1", title: "boot", mounted: true, mountpoint: "/boot" }
  const device = { name: "sdb", path: "/dev/sdb", volumes: [volume] }
  assert.match(api.canFormat(FORMAT_CAPS, volume, device), /system mount/)
})

test("a volume that is not on the drive it was handed with is refused", () => {
  const other = stick({ name: "sdc1", path: "/dev/sdc1" })
  assert.match(api.canFormat(FORMAT_CAPS, FORMAT_VOLUME, other), /not on a removable drive/)
  assert.match(api.canFormat(FORMAT_CAPS, FORMAT_VOLUME, null), /not on a removable drive/)
})

test("a device-mapper node is not a removable drive this panel formats", () => {
  const device = { name: "dm-0", path: "/dev/dm-0", removable: true, volumes: [FORMAT_VOLUME] }
  assert.match(api.canFormat(FORMAT_CAPS, FORMAT_VOLUME, device), /not on a removable drive/)
})

test("a drive that never came out of a scan is not formattable at all", () => {
  const device = { name: "sdb", path: "/dev/sdb", volumes: [FORMAT_VOLUME] }
  assert.match(api.canFormat(FORMAT_CAPS, FORMAT_VOLUME, device), /not on a removable drive/,
    "removability is only knowable from the lsblk node, so a device without the answer is refused")
  assert.strictEqual(FORMAT_DRIVE.removable, true, "one that did come out of a scan carries it")
})

test("a mounted volume is refused rather than unmounted on the way", () => {
  const drive = stick({ mountpoint: "/run/media/wian47/STICK" })
  assert.strictEqual(api.canFormat(FORMAT_CAPS, drive.volumes[0], drive), "Unmount STICK first")
})

test("an open encrypted container is locked first, not formatted through", () => {
  const drive = api.parse(tree([disk({ children: [part({
    fstype: "crypto_LUKS", label: null,
    children: [{ name: "luks-x", path: "/dev/mapper/luks-x", type: "crypt", fstype: "ext4",
                 label: "VAULT", mountpoint: null, children: [] }]
  })] })]))[0]
  assert.strictEqual(api.canFormat(FORMAT_CAPS, drive.volumes[0], drive),
    "Lock VAULT before formatting it")
})

test("a locked container can be erased, because that is how an encrypted stick is reused", () => {
  const drive = stick({ fstype: "crypto_LUKS", label: null })
  assert.strictEqual(api.canFormat(FORMAT_CAPS, drive.volumes[0], drive), null)
})

test("nothing is formattable while udisks has not said what it can create", () => {
  assert.match(api.canFormat(api.parseFsCapabilities(""), FORMAT_VOLUME, FORMAT_DRIVE), /has not said/)
})

test("a volume that clears every rule is allowed", () => {
  assert.strictEqual(api.canFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE), null)
  assert.strictEqual(api.canFormat(FORMAT_CAPS, null, FORMAT_DRIVE), "No volume selected")
})

test("every refusal canFormat has is a refusal the plan has", () => {
  const drive = stick({ mountpoint: "/run/media/wian47/STICK" })
  const result = api.validateFormat(FORMAT_CAPS, drive.volumes[0], drive, plan({}))
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.reason, api.canFormat(FORMAT_CAPS, drive.volumes[0], drive))
})

test("a plan aimed at a volume other than the one it is checked against is refused", () => {
  const result = api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, plan({ fsPath: "/dev/sdb2" }))
  assert.strictEqual(result.ok, false)
  assert.match(result.reason, /planned for a different volume/,
    "a /dev path is reusable, so a plan made for one stick must not run against its replacement")
})

test("a plan that does not say whether to erase the drive first is refused", () => {
  for (const quick of [undefined, null, "yes", 1]) {
    assert.strictEqual(api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, plan({ quick })).ok,
      false, String(quick))
  }
})

test("a filesystem udisks cannot create is refused by name", () => {
  const result = api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, plan({ fstype: "swap" }))
  assert.strictEqual(result.ok, false)
  assert.match(result.reason, /cannot be created here/)
})

test("no filesystem chosen is its own answer rather than a silent default", () => {
  assert.match(api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, plan({ fstype: "" })).reason,
    /Choose a filesystem/)
})

test("the label is counted against the filesystem being created, not the one being replaced", () => {
  const roomy = api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE,
    plan({ fstype: "ext4", label: "SIXTEEN CHARSXX" }))
  assert.strictEqual(roomy.ok, true, "the volume is FAT32 today, but ext4 takes sixteen characters")

  const tight = api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE,
    plan({ fstype: "exfat", label: "SIXTEEN CHARSXX" }))
  assert.strictEqual(tight.ok, false)
  assert.match(tight.reason, /exFAT labels are at most 11 characters/)
})

test("a label the target filesystem forbids is refused before the drive is touched", () => {
  const result = api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE,
    plan({ fstype: "vfat", label: "MY:DISK" }))
  assert.strictEqual(result.ok, false)
  assert.match(result.reason, /cannot contain :/)
})

test("an empty label is a real answer here too — the drive ships without one", () => {
  assert.strictEqual(api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, plan({ label: "" })).ok, true)
})

test("a plan that clears every guard is approved", () => {
  assert.deepStrictEqual(api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, plan({})),
    { ok: true, reason: "" })
})

test("no plan at all is refused rather than defaulted", () => {
  assert.strictEqual(api.validateFormat(FORMAT_CAPS, FORMAT_VOLUME, FORMAT_DRIVE, null).ok, false)
})

test("the confirmation is the kernel name of the volume, not its label", () => {
  assert.strictEqual(api.formatToken(FORMAT_VOLUME), "sdb1")
  assert.strictEqual(api.formatConfirmed(FORMAT_VOLUME, "sdb1"), true)
  assert.strictEqual(api.formatConfirmed(FORMAT_VOLUME, "  sdb1  "), true)
})

test("a confirmation that does not match exactly confirms nothing", () => {
  for (const typed of ["", "sdb", "SDB1", "sdb2", "STICK", "yes"]) {
    assert.strictEqual(api.formatConfirmed(FORMAT_VOLUME, typed), false, JSON.stringify(typed))
  }
  assert.strictEqual(api.formatConfirmed(null, ""), false)
  assert.strictEqual(api.formatConfirmed({ name: "" }, ""), false, "a volume with no name cannot be confirmed")
})

test("a stick with no partition table is confirmed by the disk's own name", () => {
  const drive = api.parse(tree([disk({ fstype: "exfat", label: "RAW", children: [] })]))[0]
  assert.strictEqual(api.formatToken(drive.volumes[0]), "sdb")
})

test("the warning names the volume, its size, and the node about to be erased", () => {
  const warning = api.formatWarning(FORMAT_VOLUME)
  assert.match(warning, /STICK/)
  assert.match(warning, /14\.6 GB/)
  assert.match(warning, /\/dev\/sdb1/)
  assert.strictEqual(api.formatWarning(null), "")
})

test("the line afterwards says what the drive became", () => {
  assert.strictEqual(api.describeFormat(FORMAT_VOLUME, "exfat"), "Formatted STICK as exFAT")
  assert.strictEqual(api.describeFormat(null, ""), "Formatted the volume")
})

console.log("\na filesystem left unmounted")

test("the work that landed is still reported, with the part to act on", () => {
  assert.strictEqual(api.remountWarning("Renamed STICK to BACKUP"),
    "Renamed STICK to BACKUP, but it could not be mounted again")
})

test("an operation with no message of its own still says what went wrong", () => {
  assert.strictEqual(api.remountWarning(""), "The filesystem could not be mounted again")
  assert.strictEqual(api.remountWarning(null), "The filesystem could not be mounted again")
})

test("the remount failure has an exit code of its own, distinct from success", () => {
  assert.strictEqual(api.EXIT_REMOUNT_FAILED, 75)
  assert.notStrictEqual(api.EXIT_REMOUNT_FAILED, 0,
    "swallowing it reported a drive as renamed while it sat unmounted")
})

console.log("\nmount options")

const PROC_MOUNTS = [
  "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
  "/dev/sda1 /run/media/wian47/USB exfat rw,nosuid,nodev,relatime,uid=1000 0 0",
  "/dev/sdb1 /run/media/wian47/MY\\040RESCUE vfat ro,nosuid,nodev,relatime 0 0",
  ""
].join("\n")

const FLAGS = api.parseMountFlags(PROC_MOUNTS)

test("a read-only mount is recognised as one", () => {
  assert.strictEqual(FLAGS["/run/media/wian47/MY RESCUE"].readOnly, true)
})

test("a writable mount is not", () => {
  assert.strictEqual(FLAGS["/run/media/wian47/USB"].readOnly, false)
  assert.strictEqual(FLAGS["/"].readOnly, false)
})

test("the octal escaping in /proc/mounts is undone", () => {
  assert.ok(FLAGS["/run/media/wian47/MY RESCUE"],
    "lsblk reports the mount point with a real space; /proc/mounts writes MY\\040RESCUE, " +
    "and a lookup that skips the unescaping misses every drive whose label has a space")
  assert.strictEqual(FLAGS["/run/media/wian47/MY\\040RESCUE"], undefined,
    "the escaped form must not be what ends up as the key")
})

test("tabs, newlines and backslashes come back too", () => {
  assert.strictEqual(api.unescapeMountPath("/mnt/a\\040b"), "/mnt/a b")
  assert.strictEqual(api.unescapeMountPath("/mnt/a\\011b"), "/mnt/a\tb")
  assert.strictEqual(api.unescapeMountPath("/mnt/a\\134b"), "/mnt/a\\b")
  assert.strictEqual(api.unescapeMountPath("/mnt/plain"), "/mnt/plain")
})

test("a later mount on the same point shadows the earlier one", () => {
  const flags = api.parseMountFlags([
    "/dev/sda1 /mnt vfat rw,relatime 0 0",
    "/dev/sda1 /mnt vfat ro,relatime 0 0"
  ].join("\n"))
  assert.strictEqual(flags["/mnt"].readOnly, true, "the top of the stack is what you are looking at")
})

test("a volume is only read-only when it is actually mounted", () => {
  const mounted = { mounted: true, mountpoint: "/run/media/wian47/MY RESCUE" }
  const unmounted = { mounted: false, mountpoint: "" }
  assert.strictEqual(api.isReadOnly(FLAGS, mounted), true)
  assert.strictEqual(api.isReadOnly(FLAGS, unmounted), false)
  assert.strictEqual(api.isReadOnly(FLAGS, null), false)
  assert.strictEqual(api.isReadOnly({}, mounted), false)
})

test("the row says read-only ahead of the free space it cannot use", () => {
  const volume = {
    mounted: true, fstype: "vfat", fstypeLabel: "FAT32", encrypted: false,
    fsavail: 1048576, sizeBytes: 2097152, mountpoint: "/mnt"
  }
  assert.match(api.volumeMeta(volume, true), /FAT32 · Read-only · 1\.0 MB free/)
  assert.doesNotMatch(api.volumeMeta(volume, false), /Read-only/)
  assert.doesNotMatch(api.volumeMeta(volume), /Read-only/, "the flag is optional and defaults off")
})

console.log("\ntelling a copy from our own remount")

test("one busy sample is not a copy — it is the remount we just did", () => {
  const ticks = api.advanceBusy(0, true)
  assert.strictEqual(ticks, 1)
  assert.strictEqual(api.sustainedBusy(ticks), false,
    "renaming twice in a row was refused for writes the first rename itself caused")
})

test("two consecutive busy samples is a copy", () => {
  let ticks = 0
  ticks = api.advanceBusy(ticks, true)
  ticks = api.advanceBusy(ticks, true)
  assert.strictEqual(ticks, 2)
  assert.strictEqual(api.sustainedBusy(ticks), true)
})

test("a quiet sample resets the tally, so bursts do not accumulate", () => {
  let ticks = api.advanceBusy(api.advanceBusy(0, true), false)
  assert.strictEqual(ticks, 0)
  assert.strictEqual(api.sustainedBusy(api.advanceBusy(ticks, true)), false)
})

test("an unseen device has no tally and is not treated as busy", () => {
  assert.strictEqual(api.sustainedBusy(undefined), false)
  assert.strictEqual(api.sustainedBusy(null), false)
  assert.strictEqual(api.advanceBusy(undefined, true), 1)
})

test("it is the same threshold eject already waits out, in reverse", () => {
  assert.strictEqual(api.BUSY_TICKS_BEFORE_REFUSING, 2)
  const step = api.advanceQuiet(false, 1, 2)
  assert.strictEqual(step.run, true, "eject needs two quiet samples; this needs two busy ones")
})

console.log("\nwhat the sleep guard unmounts")

test("only mounted volumes are targets", () => {
  const devices = api.parse(tree([disk({ children: [
    part({ mountpoint: "/run/media/wian47/A" }),
    part({ name: "sdb2", path: "/dev/sdb2", mountpoint: null })
  ] })]))
  assert.deepStrictEqual(api.suspendTargets(devices), ["/dev/sdb1"])
})

test("every mounted volume across every drive is included", () => {
  const devices = api.parse(tree([
    disk({ children: [part({ mountpoint: "/run/media/wian47/A" })] }),
    disk({ name: "sdc", path: "/dev/sdc",
           children: [part({ name: "sdc1", path: "/dev/sdc1", mountpoint: "/run/media/wian47/B" })] })
  ]))
  assert.deepStrictEqual(api.suspendTargets(devices), ["/dev/sdb1", "/dev/sdc1"])
})

test("an unlocked LUKS volume is unmounted by its mapper node, not the partition", () => {
  const devices = api.parse(tree([disk({ children: [part({
    fstype: "crypto_LUKS", label: null,
    children: [{ name: "luks-x", path: "/dev/mapper/luks-x", type: "crypt", fstype: "ext4",
                 label: "VAULT", mountpoint: "/run/media/wian47/VAULT", children: [] }]
  })] })]))
  assert.deepStrictEqual(api.suspendTargets(devices), ["/dev/mapper/luks-x"],
    "udisksctl unmount takes the filesystem's node, which for LUKS is the mapper device")
})

test("nothing mounted means nothing to unmount", () => {
  assert.deepStrictEqual(api.suspendTargets([]), [])
  assert.deepStrictEqual(api.suspendTargets(null), [])
})

console.log("\nunlocking")

test("the cleartext device is read out of what udisksctl says", () => {
  assert.strictEqual(api.parseUnlockedMapper("Unlocked /dev/sdb1 as /dev/dm-0.\n"), "/dev/dm-0")
})

test("a mapper name containing a dot survives the trailing full stop", () => {
  assert.strictEqual(
    api.parseUnlockedMapper("Unlocked /dev/sdb1 as /dev/mapper/luks-a.b.\n"),
    "/dev/mapper/luks-a.b",
    "the period is the sentence ending, not a delimiter")
})

test("an answer that names no device yields nothing rather than a guess", () => {
  for (const raw of ["", "\n", "Error unlocking", "Unlocked /dev/sdb1"]) {
    assert.strictEqual(api.parseUnlockedMapper(raw), "", JSON.stringify(raw))
  }
})

test("locking is offered exactly when unlocking is not", () => {
  const locked = { encrypted: true, unlocked: false }
  const open = { encrypted: true, unlocked: true }
  const plain = { encrypted: false, unlocked: false }
  assert.strictEqual(api.canLock(open), true)
  assert.strictEqual(api.canLock(locked), false)
  assert.strictEqual(api.canLock(plain), false)
  assert.strictEqual(api.canLock(null), false)
  assert.notStrictEqual(api.canLock(open), api.canUnlock(open))
  assert.notStrictEqual(api.canLock(locked), api.canUnlock(locked))
})

test("only a locked encrypted volume can be unlocked", () => {
  assert.strictEqual(api.canUnlock({ encrypted: true, unlocked: false }), true)
  assert.strictEqual(api.canUnlock({ encrypted: true, unlocked: true }), false)
  assert.strictEqual(api.canUnlock({ encrypted: false, unlocked: false }), false)
  assert.strictEqual(api.canUnlock(null), false)
})

console.log("\nwhat a connect hook reports")

test("reads the two lines a hook is asked to write", () => {
  const progress = api.parseHookProgress("percent=42\nstatus=Copying documents\n")
  assert.strictEqual(progress.percent, 42)
  assert.strictEqual(progress.status, "Copying documents")
  assert.strictEqual(progress.done, false)
})

test("a bare number on its own line is a percent", () => {
  // The laziest possible hook is `echo 60 > "$3"`, and it should work.
  assert.strictEqual(api.parseHookProgress("60\n").percent, 60)
  assert.strictEqual(api.parseHookProgress("60").status, "")
})

test("a percent outside nought to a hundred is brought back inside", () => {
  assert.strictEqual(api.parseHookProgress("percent=140").percent, 100)
  assert.strictEqual(api.parseHookProgress("percent=-5").percent, 0)
})

test("a fraction of a percent never rounds up into a finished copy", () => {
  assert.strictEqual(api.parseHookProgress("percent=99.6").percent, 99)
  assert.strictEqual(api.parseHookProgress("percent=0.9").percent, 0)
})

test("a hook reporting only a status has no percent to draw", () => {
  const progress = api.parseHookProgress("status=Verifying")
  assert.strictEqual(progress.percent, null)
  assert.strictEqual(progress.status, "Verifying")
})

test("a percent nobody can read is no percent rather than nought", () => {
  assert.strictEqual(api.parseHookProgress("percent=soon").percent, null)
  assert.strictEqual(api.parseHookProgress("percent=").percent, null)
})

test("a status line is stripped like every other string a device supplies", () => {
  // A hook's status carries filenames, and a filename contains anything.
  const progress = api.parseHookProgress('status=Copying <img src="http://x/b.png">')
  assert.ok(!progress.status.includes("<") && !progress.status.includes(">"), progress.status)
})

test("a status too long for the row is cut rather than allowed to overflow", () => {
  const progress = api.parseHookProgress("status=" + "x".repeat(400))
  assert.strictEqual(progress.status.length, 120)
  assert.ok(progress.status.endsWith("…"))
})

test("a file with nothing readable in it is nothing, not an empty record", () => {
  for (const raw of ["", "\n", "garbage", "no equals sign here", null, undefined]) {
    assert.strictEqual(api.parseHookProgress(raw), null, JSON.stringify(raw))
  }
})

test("only the hook may say it is done, never the percent on its own", () => {
  assert.strictEqual(api.parseHookProgress("percent=100").done, false,
    "an rsync sitting at 100% is still flushing")
  assert.strictEqual(api.parseHookProgress("done=1").done, true)
  assert.strictEqual(api.parseHookProgress("done=true").done, true)
  assert.strictEqual(api.parseHookProgress("done=0").done, false)
})

test("a dead hook ends the progress it left sitting at 42 percent", () => {
  // The case that lies: a hook killed mid-copy stops updating its file, and
  // the last percent it wrote stays there forever.
  const state = api.hookState({ percent: 42, status: "Copying documents", done: false }, false)
  assert.strictEqual(state.active, false, "the process is gone, so the copy is over")
  assert.strictEqual(state.done, true)
  assert.strictEqual(state.percent, 42, "where it stopped is still worth reporting")
})

test("a hook still running is not finished, whatever percent it is at", () => {
  const state = api.hookState({ percent: 100, status: "", done: false }, true)
  assert.strictEqual(state.active, true)
  assert.strictEqual(state.done, false)
})

test("a hook that says it is done is done, even before its process goes", () => {
  const state = api.hookState({ percent: 80, status: "Tidying up", done: true }, true)
  assert.strictEqual(state.active, false)
  assert.strictEqual(state.done, true)
})

test("a hook that has written nothing yet is still running", () => {
  const state = api.hookState(null, true)
  assert.strictEqual(state.active, true)
  assert.strictEqual(state.percent, null)
  assert.strictEqual(state.status, "")
})

test("no hook at all is not a finished hook", () => {
  const state = api.hookState(null, false)
  assert.strictEqual(state.active, false)
  assert.strictEqual(state.done, false, "nothing ran, so nothing finished")
})

test("the row says what the hook says, and says something when it says nothing", () => {
  assert.strictEqual(api.hookLabel(api.hookState({ percent: 5, status: "Copying", done: false }, true)), "Copying")
  assert.strictEqual(api.hookLabel(api.hookState({ percent: 5, status: "", done: false }, true)),
    "Running its connect hook…")
  assert.strictEqual(api.hookLabel(api.hookState({ percent: 5, status: "Copying", done: false }, false)), "",
    "a finished hook leaves the row alone")
  assert.strictEqual(api.hookLabel(null), "")
})

test("one poll answers for every drive, each with its own liveness", () => {
  const raw = [
    "==> serial_ABC123 1 <==",
    "percent=42",
    "status=Copying documents",
    "==> serial_DEAD 0 <==",
    "percent=100",
    "==> serial_QUIET 1 <=="
  ].join("\n")
  const report = api.parseHookReport(raw)
  assert.deepStrictEqual(Object.keys(report), ["serial_ABC123", "serial_DEAD", "serial_QUIET"])
  assert.strictEqual(report["serial_ABC123"].active, true)
  assert.strictEqual(report["serial_ABC123"].status, "Copying documents")
  assert.strictEqual(report["serial_DEAD"].active, false, "the pid file is gone, so the hook is")
  assert.strictEqual(report["serial_DEAD"].done, true)
  assert.strictEqual(report["serial_QUIET"].active, true, "started, nothing written yet")
})

test("an empty or unreadable poll leaves no drive claiming a hook", () => {
  assert.deepStrictEqual(api.parseHookReport(""), {})
  assert.deepStrictEqual(api.parseHookReport("percent=50"), {},
    "a body with no header belongs to no drive")
})

test("a progress file name cannot leave the directory it belongs in", () => {
  // The drive key falls back to a device-supplied model string, and this names
  // a path the plugin then creates and writes to.
  assert.strictEqual(api.hookProgressName("serial:ABC123"), "serial_ABC123")
  assert.strictEqual(api.hookProgressName("model:../../../etc/cron.d/x:0"),
    "model_.._.._.._etc_cron.d_x_0")
  assert.ok(!api.hookProgressName("model:a/b:1").includes("/"))
  assert.strictEqual(api.hookProgressName("uuid:DEAD-BEEF"), "uuid_DEAD-BEEF")
})

test("a key that is nothing but dots gets no file name at all", () => {
  assert.strictEqual(api.hookProgressName(".."), "")
  assert.strictEqual(api.hookProgressName("."), "")
  assert.strictEqual(api.hookProgressName(""), "")
})

console.log("\ndrive health")

// Captured verbatim from `busctl get-property` against
// org.freedesktop.UDisks2.NVMe.Controller on this machine.
const SMART_NVME = [
  "SmartCriticalWarning as 0",
  "SmartTemperature q 306",
  "SmartPowerOnHours t 1417",
  'SmartSelftestStatus s "success"',
  "SmartUpdated t 1788160679"
].join("\n")

// The ATA shape, which reports its temperature as a double and its age in
// seconds rather than hours.
const SMART_ATA = [
  "SmartFailing b false",
  "SmartTemperature d 305.15",
  "SmartPowerOnSeconds t 7574400",
  "SmartNumBadSectors x 0",
  "SmartNumAttributesFailing i 0",
  'SmartSelftestStatus s "success"',
  "SmartUpdated t 1788160679"
].join("\n")

test("an NVMe temperature comes back in Celsius, not in Kelvin", () => {
  const smart = api.parseSmart(SMART_NVME)
  assert.strictEqual(smart.temperatureC, 32.8,
    "306 is what the bus says; 306 degrees and 33 kelvin are both wrong")
})

test("a second reading proves it is a conversion and not a fitted constant", () => {
  // Both points were read off this machine's bus and checked against the same
  // drive's hwmon sensors, which said 36.85 °C when the bus said 310 K.
  assert.strictEqual(api.parseSmart("SmartTemperature q 310").temperatureC, 36.8)
  assert.strictEqual(api.celsiusFromKelvin(310) - api.celsiusFromKelvin(306), 4,
    "four kelvin apart is four degrees apart")
})

test("an ATA temperature is the same unit through a different type", () => {
  assert.strictEqual(api.parseSmart(SMART_ATA).temperatureC, 32.0)
})

test("a drive's age is reported in hours whichever way it counts", () => {
  assert.strictEqual(api.parseSmart(SMART_NVME).powerOnHours, 1417)
  assert.strictEqual(api.parseSmart(SMART_ATA).powerOnHours, 2104, "7574400 seconds is 2104 hours")
})

test("the rest of the record survives the round trip", () => {
  const smart = api.parseSmart(SMART_NVME)
  assert.strictEqual(smart.supported, true)
  assert.strictEqual(smart.selftest, "success")
  assert.strictEqual(smart.updatedAt, 1788160679)
  assert.deepStrictEqual(smart.warnings, [])
  const ata = api.parseSmart(SMART_ATA)
  assert.strictEqual(ata.failing, false)
  assert.strictEqual(ata.badSectors, 0)
})

test("a drive that carries neither interface reports nothing", () => {
  // The common case, not the error case: a USB thumb drive has no SMART at all.
  for (const raw of ["", "\n", null, undefined, "some unrelated output"]) {
    const smart = api.parseSmart(raw)
    assert.strictEqual(smart.supported, false, JSON.stringify(raw))
    assert.strictEqual(smart.failing, null)
    assert.strictEqual(smart.temperatureC, null)
    assert.strictEqual(smart.powerOnHours, null)
    assert.strictEqual(smart.badSectors, null)
    assert.strictEqual(smart.selftest, null)
    assert.strictEqual(smart.updatedAt, null)
    assert.strictEqual(smart.warnings, null)
  }
})

test("a drive with no health to report is unremarkable, not a warning", () => {
  assert.strictEqual(api.smartVerdict(api.parseSmart("")), "unsupported")
  assert.strictEqual(api.smartVerdict(null), "unsupported")
  assert.strictEqual(api.smartHint(api.parseSmart("")), "",
    "a thumb drive must not grow a health row it will never fill")
})

test("a drive with nothing wrong with it is healthy", () => {
  assert.strictEqual(api.smartVerdict(api.parseSmart(SMART_NVME)), "healthy")
  assert.strictEqual(api.smartVerdict(api.parseSmart(SMART_ATA)), "healthy")
})

test("a drive that says it is failing is failing", () => {
  const smart = api.parseSmart(SMART_ATA.replace("SmartFailing b false", "SmartFailing b true"))
  assert.strictEqual(smart.failing, true)
  assert.strictEqual(api.smartVerdict(smart), "failing")
})

test("reallocated sectors are a warning, not a failure", () => {
  const smart = api.parseSmart(SMART_ATA.replace("SmartNumBadSectors x 0", "SmartNumBadSectors x 4"))
  assert.strictEqual(api.smartVerdict(smart), "warning",
    "the drive has not given up, and saying it has would be overstating it")
  assert.match(api.smartHint(smart), /4 reallocated sectors/)
})

test("an NVMe critical warning is a warning too", () => {
  const smart = api.parseSmart(SMART_NVME.replace("SmartCriticalWarning as 0",
    'SmartCriticalWarning as 1 "spare"'))
  assert.deepStrictEqual(smart.warnings, ["spare"])
  assert.strictEqual(api.smartVerdict(smart), "warning")
  assert.match(api.smartHint(smart), /spare capacity is low/)
})

test("a critical-warning flag nobody has a sentence for is repeated verbatim", () => {
  const smart = api.parseSmart('SmartCriticalWarning as 1 "something_new"')
  assert.match(api.smartHint(smart), /something_new/)
})

test("the hint is stripped like anything else headed for a tooltip we do not own", () => {
  // udisks picks these words rather than the device, but the hint reaches a
  // qs.Ui tooltip whose Text cannot be pinned from here.
  const hint = api.smartHint(api.parseSmart('SmartCriticalWarning as 1 "<img src=x>"'))
  assert.ok(!hint.includes("<") && !hint.includes(">"), hint)
})

test("several critical warnings are read as a list", () => {
  const smart = api.parseSmart('SmartCriticalWarning as 2 "spare" "degraded"')
  assert.deepStrictEqual(smart.warnings, ["spare", "degraded"])
  assert.match(api.smartHint(smart), /spare capacity is low and its reliability is degraded/)
})

test("a self-test that ended in an error is not a healthy drive", () => {
  for (const status of ["fatal", "error_read", "fatal_error", "known_seg_error"]) {
    const smart = api.parseSmart(SMART_ATA.replace('"success"', '"' + status + '"'))
    assert.strictEqual(api.smartVerdict(smart), "warning", status)
  }
})

test("a self-test somebody cancelled is not evidence of anything", () => {
  for (const status of ["success", "aborted", "interrupted", "inprogress", "ctrl_reset"]) {
    const smart = api.parseSmart(SMART_ATA.replace('"success"', '"' + status + '"'))
    assert.strictEqual(api.smartVerdict(smart), "healthy", status)
  }
})

test("zero kelvin means udisks does not know, not absolute zero", () => {
  const nvme = api.parseSmart("SmartTemperature q 0\nSmartPowerOnHours t 12")
  assert.strictEqual(nvme.temperatureC, null)
  assert.strictEqual(api.celsiusFromKelvin("0.0"), null)
  assert.strictEqual(api.celsiusFromKelvin("nonsense"), null)
})

test("the hint prints the numbers rather than judging them", () => {
  // No invented temperature threshold: a figure someone can read and look up
  // beats a line drawn here on a guess.
  const hint = api.smartHint(api.parseSmart(SMART_NVME))
  assert.strictEqual(hint, "No problems reported · 32.8 °C · 1417 hours powered on")
})

test("a failing drive is told to its owner plainly", () => {
  const smart = api.parseSmart(SMART_ATA.replace("SmartFailing b false", "SmartFailing b true"))
  assert.match(api.smartHint(smart), /^This drive reports itself as failing/)
})

test("one probe answers for every attached drive", () => {
  const raw = [
    "==> /dev/sdb <==",
    "==> /dev/sdc <==",
    SMART_ATA,
    "==> /dev/nvme0n1 <==",
    SMART_NVME
  ].join("\n")
  const report = api.parseSmartReport(raw)
  assert.deepStrictEqual(Object.keys(report), ["/dev/sdb", "/dev/sdc", "/dev/nvme0n1"])
  assert.strictEqual(report["/dev/sdb"].supported, false, "a thumb drive answers with nothing")
  assert.strictEqual(report["/dev/sdc"].powerOnHours, 2104)
  assert.strictEqual(report["/dev/nvme0n1"].temperatureC, 32.8)
})

test("a drive udisks could not resolve reads as unsupported, not as an error", () => {
  assert.deepStrictEqual(api.parseSmartReport(""), {})
  const report = api.parseSmartReport("==> /dev/sdb <==\n")
  assert.strictEqual(api.smartVerdict(report["/dev/sdb"]), "unsupported")
})

console.log("\ntemperature trends and sparklines")

test("temperature status classifies normal, warm, and hot temperatures", () => {
  assert.strictEqual(api.tempStatus(null), "unknown")
  assert.strictEqual(api.tempStatus(undefined), "unknown")
  assert.strictEqual(api.tempStatus(35), "normal")
  assert.strictEqual(api.tempStatus(47.9), "normal")
  assert.strictEqual(api.tempStatus(48), "warm")
  assert.strictEqual(api.tempStatus(59.9), "warm")
  assert.strictEqual(api.tempStatus(60), "hot")
  assert.strictEqual(api.tempStatus(75), "hot")
})

test("temperature statistics track min, max, current, and trend", () => {
  const stats = api.tempStats([40, 41, 42], 43)
  assert.strictEqual(stats.min, 40)
  assert.strictEqual(stats.max, 43)
  assert.strictEqual(stats.current, 43)
  assert.strictEqual(stats.trend, "rising")

  const cooling = api.tempStats([45, 43], 42)
  assert.strictEqual(cooling.trend, "cooling")

  const stable = api.tempStats([40.1, 40.2], 40.3)
  assert.strictEqual(stable.trend, "stable")

  const empty = api.tempStats([], null)
  assert.strictEqual(empty.min, null)
  assert.strictEqual(empty.trend, "stable")
})

test("sparkline coordinates normalize points within canvas bounds", () => {
  const pts = api.sparklineCoords([30, 40, 50], 44, 16, 2)
  assert.strictEqual(pts.length, 3)
  assert.strictEqual(pts[0].x, 2)
  assert.strictEqual(pts[2].x, 42)
  // Highest temperature (50) maps to top coordinate (pad = 2)
  assert.strictEqual(pts[2].y, 2)
  // Lowest temperature (30) maps to bottom coordinate (h - pad = 14)
  assert.strictEqual(pts[0].y, 14)

  const single = api.sparklineCoords([40], 44, 16, 2)
  assert.strictEqual(single.length, 2)
  assert.strictEqual(single[0].y, 8)

  const empty = api.sparklineCoords([], 44, 16, 2)
  assert.deepStrictEqual(empty, [])
})

console.log("\nnetwork and cloud storage")

test("isNetworkFs detects remote network and cloud filesystems", () => {
  assert.strictEqual(api.isNetworkFs("nfs", "nas:/share"), true)
  assert.strictEqual(api.isNetworkFs("nfs4", "192.168.1.100:/export"), true)
  assert.strictEqual(api.isNetworkFs("cifs", "//server/share"), true)
  assert.strictEqual(api.isNetworkFs("smb3", "//nas/photos"), true)
  assert.strictEqual(api.isNetworkFs("fuse.sshfs", "user@host:/dir"), true)
  assert.strictEqual(api.isNetworkFs("fuse.rclone", "gdrive:"), true)
  assert.strictEqual(api.isNetworkFs("davfs", "https://cloud.com/dav"), true)

  // Local filesystems should be false
  assert.strictEqual(api.isNetworkFs("ext4", "/dev/sda1"), false)
  assert.strictEqual(api.isNetworkFs("btrfs", "/dev/nvme0n1p2"), false)
  assert.strictEqual(api.isNetworkFs("vfat", "/dev/sdb1"), false)
})

test("networkShareLabel and glyph assign recognizable metadata", () => {
  assert.strictEqual(api.networkShareLabel("nfs4"), "NFS")
  assert.strictEqual(api.networkShareLabel("cifs"), "Samba (CIFS)")
  assert.strictEqual(api.networkShareLabel("fuse.sshfs"), "SSHFS")
  assert.strictEqual(api.networkShareLabel("fuse.rclone"), "Cloud (Rclone)")

  assert.strictEqual(api.networkShareGlyph("nfs"), api.GLYPH_SERVER)
  assert.strictEqual(api.networkShareGlyph("fuse.rclone"), api.GLYPH_CLOUD)
})

test("parseNetworkMounts parses findmnt json output", () => {
  const jsonInput = JSON.stringify({
    filesystems: [
      {
        target: "/mnt/nas",
        source: "192.168.1.50:/volume1/data",
        fstype: "nfs4",
        options: "rw,relatime,vers=4.2",
        size: 1073741824000,
        used: 536870912000,
        avail: 536870912000
      },
      {
        target: "/",
        source: "/dev/nvme0n1p2",
        fstype: "btrfs",
        options: "rw,noatime,compress=zstd:1"
      }
    ]
  })

  const mounts = api.parseNetworkMounts(jsonInput)
  assert.strictEqual(mounts.length, 1)
  assert.strictEqual(mounts[0].mountpoint, "/mnt/nas")
  assert.strictEqual(mounts[0].server, "192.168.1.50")
  assert.strictEqual(mounts[0].typeLabel, "NFS")
  assert.strictEqual(mounts[0].readOnly, false)
  assert.strictEqual(mounts[0].usedFraction, 0.5)
})

test("parseNetworkMounts parses /proc/mounts text fallback", () => {
  const rawText = [
    "rootfs / rootfs rw 0 0",
    "192.168.1.20:/srv/nfs /mnt/share nfs4 rw,relatime 0 0",
    "//storage.local/backup /media/backup cifs ro,nosuid 0 0"
  ].join("\n")

  const mounts = api.parseNetworkMounts(rawText)
  assert.strictEqual(mounts.length, 2)
  assert.strictEqual(mounts[0].mountpoint, "/mnt/share")
  assert.strictEqual(mounts[0].server, "192.168.1.20")
  assert.strictEqual(mounts[0].readOnly, false)
  assert.strictEqual(mounts[1].mountpoint, "/media/backup")
  assert.strictEqual(mounts[1].server, "storage.local")
  assert.strictEqual(mounts[1].readOnly, true)
})

test("cloudProvider returns matched provider or fallback", () => {
  const gdrive = api.cloudProvider("drive")
  assert.strictEqual(gdrive.label, "Google Drive")
  assert.strictEqual(gdrive.defaultFolder, "~/Google Drive")

  const mega = api.cloudProvider("mega")
  assert.strictEqual(mega.label, "Mega")

  const onedrive = api.cloudProvider("onedrive")
  assert.strictEqual(onedrive.label, "Microsoft OneDrive")

  const fallback = api.cloudProvider("unknown_provider")
  assert.strictEqual(fallback.label, "Other rclone Remote")
})

test("parseCloudStore, withCloudAccount, and withoutCloudAccount manage accounts", () => {
  const initial = api.parseCloudStore("")
  assert.deepStrictEqual(initial.accounts, [])

  const withOne = api.withCloudAccount(initial, {
    remoteName: "gdrive-work",
    type: "drive",
    folderPath: "~/Work Drive",
    mountPath: "~/Work-Browse"
  })
  assert.strictEqual(withOne.accounts.length, 1)
  assert.strictEqual(withOne.accounts[0].remoteName, "gdrive-work")

  const withTwo = api.withCloudAccount(withOne, {
    remoteName: "mega-personal",
    type: "mega"
  })
  assert.strictEqual(withTwo.accounts.length, 2)

  // Updating existing account
  const updated = api.withCloudAccount(withTwo, {
    remoteName: "gdrive-work",
    folderPath: "~/Google Drive Work"
  })
  assert.strictEqual(updated.accounts.length, 2)
  assert.strictEqual(updated.accounts[0].folderPath, "~/Google Drive Work")

  const removed = api.withoutCloudAccount(updated, "gdrive-work")
  assert.strictEqual(removed.accounts.length, 1)
  assert.strictEqual(removed.accounts[0].remoteName, "mega-personal")
})

test("parseCloudStatus parses valid and fallback status", () => {
  const parsed = api.parseCloudStatus(JSON.stringify({
    ok: true,
    installed: true,
    authenticated: true,
    statusText: "Synced",
    selectedCount: 3,
    localBytes: 104857600,
    usedBytes: 5000000000,
    quotaBytes: 15000000000,
    quotaKnown: true
  }), "gdrive")
  assert.strictEqual(parsed.authenticated, true)
  assert.strictEqual(parsed.statusText, "Synced")
  assert.strictEqual(parsed.selectedCount, 3)

  const empty = api.parseCloudStatus("", "myremote")
  assert.strictEqual(empty.remoteName, "myremote")
  assert.strictEqual(empty.authenticated, false)
})

test("parseCloudFolders parses folder lists, stale bytes, and root files", () => {
  const json = JSON.stringify({
    ok: true,
    folders: [
      { name: "Documents", selected: true, localBytes: 50000, onDisk: true },
      { name: "Photos", selected: false, localBytes: 20000, onDisk: true, stale: true }
    ],
    rootFiles: true,
    rootFileCount: 5,
    rootFileBytes: 12000,
    staleBytes: 20000,
    staleCount: 1
  })
  const folders = api.parseCloudFolders(json)
  assert.strictEqual(folders.folders.length, 2)
  assert.strictEqual(folders.staleCount, 1)
  assert.strictEqual(folders.staleBytes, 20000)
  assert.strictEqual(folders.rootFileCount, 5)
})

test("cloud tile: free space over the bar, size on disk beside it", () => {
  const TB = 1024 ** 4, GB = 1024 ** 3
  assert.strictEqual(api.cloudSpaceText({ usedBytes: 0.3 * TB, quotaBytes: 5 * TB, quotaKnown: true }), "4.7 TB free of 5.0 TB (6% used)")
  assert.strictEqual(api.cloudSpaceText({ usedBytes: 6 * TB, quotaBytes: 5 * TB, quotaKnown: true }), "6.0 TB used of 5.0 TB · over quota")
  assert.strictEqual(api.cloudSpaceText({ usedBytes: 2 * GB, quotaBytes: 0, quotaKnown: false }), "2.0 GB used")
  assert.strictEqual(api.cloudSpaceText({ usedBytes: 0, quotaKnown: false }), "")
  assert.strictEqual(api.cloudOnDiskText({ localBytes: 4.1 * GB }), "4.1 GB on disk")
  assert.strictEqual(api.cloudOnDiskText({ localBytes: 4.1 * GB, localBytesApprox: true }), "≈ 4.1 GB on disk")
})

test("cloud formatters: relativeTime, formatCloudBytes, cloudUsageText, shortHomePath", () => {
  assert.strictEqual(api.formatCloudBytes(0), "0 B")
  assert.strictEqual(api.formatCloudBytes(1048576), "1.0 MB")
  assert.strictEqual(api.cloudUsageText(1048576, 5000000, true), "1.0 MB of 4.8 MB")

  assert.strictEqual(api.shortHomePath("/home/user/Google Drive", "/home/user"), "~/Google Drive")
  assert.strictEqual(api.shortHomePath("/home/user", "/home/user"), "~")
  assert.strictEqual(api.shortHomePath("/mnt/nas", "/home/user"), "/mnt/nas")

  const nowSec = 1700000000
  assert.strictEqual(api.relativeTime(nowSec - 10, nowSec * 1000), "Just now")
  assert.strictEqual(api.relativeTime(nowSec - 120, nowSec * 1000), "2m ago")
  assert.strictEqual(api.relativeTime(nowSec - 7200, nowSec * 1000), "2h ago")
  assert.strictEqual(api.relativeTime(0), "Never")
})

test("cloudProviderOptions returns list of providers with glyph and label", () => {
  const options = api.cloudProviderOptions()
  assert.strictEqual(options.length, 6)
  assert.strictEqual(options[0].value, "drive")
  assert(options[0].label.includes("Google Drive"))
  assert(options[0].label.includes(api.GLYPH_GOOGLE_DRIVE))
  assert.strictEqual(options[1].value, "mega")
  assert(options[1].label.includes("Mega"))
  assert(options[1].label.includes(api.GLYPH_MEGA))
  assert.strictEqual(options[2].value, "onedrive")
  assert(options[2].label.includes("Microsoft OneDrive"))
  assert(options[2].label.includes(api.GLYPH_ONEDRIVE))
  assert.strictEqual(options[3].value, "dropbox")
  assert(options[3].label.includes("Dropbox"))
  assert(options[3].label.includes(api.GLYPH_DROPBOX))
  assert.strictEqual(options[4].value, "webdav")
  assert(options[4].label.includes("Nextcloud / WebDAV"))
  assert(options[4].label.includes(api.GLYPH_SERVER))
  assert.strictEqual(options[5].value, "other")
  assert(options[5].label.includes("Other rclone Remote"))
  assert(options[5].label.includes(api.GLYPH_CLOUD))
})

test("cloudAuthCommand formats rclone setup commands correctly", () => {
  assert(api.cloudAuthCommand("gdrive-work", "drive").includes("rclone config create 'gdrive-work' drive scope=drive config_is_local=true"))
  assert(api.cloudAuthCommand("personal", "onedrive").includes("rclone config create 'personal' onedrive config_is_local=true"))
  assert(api.cloudAuthCommand("box", "dropbox").includes("rclone config create 'box' dropbox config_is_local=true"))
  assert(api.cloudAuthCommand("megadrive", "mega").includes("rclone config create 'megadrive' mega"))
  assert.strictEqual(api.cloudAuthCommand("", "drive"), "rclone config")
})

test("parseCloudStatus preserves accountEmail and accountName", () => {
  const parsed = api.parseCloudStatus(JSON.stringify({
    ok: true,
    authenticated: true,
    accountEmail: "user@example.com",
    accountName: "Example User"
  }), "gdrive")
  assert.strictEqual(parsed.accountEmail, "user@example.com")
  assert.strictEqual(parsed.accountName, "Example User")
})

test("parseCloudRemotes parses remote list with authentication status", () => {
  const json = JSON.stringify({
    ok: true,
    remotes: [
      { name: "gdrive", type: "drive", authenticated: true },
      { name: "testremote", type: "drive", authenticated: false }
    ]
  })
  const remotes = api.parseCloudRemotes(json)
  assert.strictEqual(remotes.length, 2)
  assert.strictEqual(remotes[0].name, "gdrive")
  assert.strictEqual(remotes[0].authenticated, true)
  assert.strictEqual(remotes[1].name, "testremote")
  assert.strictEqual(remotes[1].authenticated, false)
})

// A machine shaped like the one this was found on: swap on zram, / and /home
// on LUKS+btrfs on an NVMe, /boot beside it, and one USB stick. With internal
// storage on show, the sleep guard used to try to unmount all of it.
function laptopTree() {
  return tree([
    disk({ name: "sda", path: "/dev/sda", size: 2004877312, vendor: "VendorCo", model: "ProductCode",
           fstype: "vfat", fsver: "FAT16", mountpoint: "/run/media/me/disk",
           mountpoints: ["/run/media/me/disk"], rev: "2.00", "disc-max": 0, rota: true, children: [] }),
    { name: "zram0", path: "/dev/zram0", type: "disk", rm: false, hotplug: false, size: 67108864000,
      fstype: "swap", mountpoint: "[SWAP]", mountpoints: ["[SWAP]"], children: [] },
    { name: "nvme0n1", path: "/dev/nvme0n1", type: "disk", rm: false, hotplug: false, size: 512110190592,
      tran: "nvme", model: "SAMSUNG MZVLQ512HBLU-00BTW", serial: "S123", rev: "FXM7201Q",
      pttype: "gpt", rota: false, "disc-max": 2199023255040, children: [
        { name: "nvme0n1p1", path: "/dev/nvme0n1p1", type: "part", size: 2147483648, fstype: "vfat",
          fsver: "FAT32", parttypename: "EFI System", mountpoint: "/boot", mountpoints: ["/boot"], children: [] },
        { name: "nvme0n1p2", path: "/dev/nvme0n1p2", type: "part", size: 509961011200, fstype: "crypto_LUKS",
          children: [{ name: "root", path: "/dev/mapper/root", type: "crypt", fstype: "btrfs",
                       mountpoint: "/home", mountpoints: ["/home", "/var/log", "/"], children: [] }] }
      ] }
  ])
}

console.log("\nwhich drives the safety machinery watches")

test("the sleep guard never targets the system disk, its boot partition, or zram swap", () => {
  const devices = api.parse(laptopTree(), true)
  assert.strictEqual(devices.length, 3, "all three show with internal storage on")
  assert.deepStrictEqual(api.suspendTargets(devices), ["/dev/sda"])
})

test("an internal data disk that is not the system disk is not a sleep target either", () => {
  const devices = api.parse(tree([
    { name: "sdb", path: "/dev/sdb", type: "disk", rm: false, hotplug: false, tran: "sata", size: 1e12,
      children: [part({ name: "sdb1", path: "/dev/sdb1", rm: false, hotplug: false, mountpoint: "/mnt/data" })] }
  ]), true)
  assert.strictEqual(devices.length, 1)
  assert.strictEqual(devices[0].isSystem, false)
  assert.deepStrictEqual(api.suspendTargets(devices), [], "nobody unplugs an internal SATA disk mid-sleep")
})

test("ejectable means removable and not holding the system", () => {
  const devices = api.parse(laptopTree(), true)
  assert.deepStrictEqual(api.ejectableDevices(devices).map(d => d.path), ["/dev/sda"])
  assert.strictEqual(api.isEjectable(null), false)
})

console.log("\ndrive kinds")

test("a USB stick is told apart from a portable disk by model, then by size", () => {
  const kind = overrides => api.parse(tree([disk(overrides)]))[0].kind
  assert.strictEqual(kind({ model: "Cruzer Blade", size: 512e9 }), "thumb", "the model name wins over size")
  assert.strictEqual(kind({ model: "Generic Disk", size: 64e9 }), "thumb")
  assert.strictEqual(kind({ model: "Generic Disk", size: 2e12 }), "external")
  assert.strictEqual(api.parse(tree([disk({ model: "Generic Disk", size: 64e9 })]), false, 32 * 1024 ** 3)[0].kind,
    "external", "the size limit is a setting")
})

test("SD cards, internal disks and the system disk each get their own kind and glyph", () => {
  const sd = api.parse(tree([disk({ name: "mmcblk0", path: "/dev/mmcblk0", tran: "", model: "" })]))[0]
  assert.strictEqual(sd.kind, "sd")
  assert.strictEqual(sd.glyph, api.GLYPH_SD)
  const devices = api.parse(laptopTree(), true)
  assert.strictEqual(devices[0].kind, "thumb")
  assert.strictEqual(devices[0].glyph, api.GLYPH_USB)
  assert.strictEqual(devices[1].kind, "swap")
  assert.strictEqual(devices[2].kind, "system")
  assert.strictEqual(devices[2].kindLabel, "System drive")
  assert.strictEqual(devices[2].glyph, api.GLYPH_INTERNAL)
})

test("the new lsblk columns land on devices and volumes", () => {
  const devices = api.parse(laptopTree(), true)
  const nvme = devices[2]
  assert.strictEqual(nvme.rev, "FXM7201Q")
  assert.strictEqual(nvme.partTable, "gpt")
  assert.strictEqual(nvme.rotational, false)
  assert.strictEqual(nvme.discardMax, 2199023255040)
  assert.strictEqual(nvme.volumes[0].partTypeName, "EFI System")
  assert.strictEqual(nvme.volumes[0].fsver, "FAT32")
  assert.strictEqual(devices[0].discardMax, 0, "zero is an answer: no TRIM")
  assert.strictEqual(api.parse(tree([disk({})]))[0].discardMax, null, "a column lsblk left out stays unknown")
})

console.log("\ndrive info")

test("USB, NVMe and SATA links are named the way people know them", () => {
  const links = api.parseLinkReport([
    "==> sda <==", "usbSpeed=480", "usbVersion=2.00", "usbId=346d:5678",
    "==> nvme0n1 <==", "pcieSpeed=8.0 GT/s PCIe", "pcieWidth=4", "pcieMaxSpeed=16.0 GT/s PCIe", "pcieMaxWidth=4",
    "==> sdb <==", "sataSpeed=6.0 Gbps", "bogus=1"
  ].join("\n"))
  assert.deepStrictEqual(Object.keys(links), ["sda", "nvme0n1", "sdb"])
  assert.strictEqual(links.sdb.bogus, undefined, "only known keys are kept")
  assert.strictEqual(api.connectionText({ tran: "usb", name: "sda" }, links.sda), "USB 2.0 (480 Mb/s)")
  assert.strictEqual(api.connectionText({ tran: "nvme", name: "nvme0n1" }, links.nvme0n1),
    "NVMe · PCIe 3.0 ×4 (capable of PCIe 4.0 ×4)")
  assert.strictEqual(api.connectionText({ tran: "sata", name: "sdb" }, links.sdb), "SATA · 6.0 Gb/s")
  assert.strictEqual(api.connectionText({ tran: "sata", name: "sdb" }, { sataSpeed: "<unknown>" }), "SATA")
  assert.strictEqual(api.connectionText({ tran: "usb", name: "sdc" }, {}), "USB", "no probe yet still says USB")
  assert.strictEqual(api.usbSpeedLabel("5000"), "USB 3.0 (5 Gb/s)")
  assert.strictEqual(api.pcieLabel("32.0 GT/s PCIe", "4"), "PCIe 5.0 ×4")
  assert.strictEqual(api.pcieLabel("Unknown", "4"), "")
})

test("a USB 3 device stuck on a USB 2 link is hinted at, a plain USB 2 stick is not", () => {
  assert.strictEqual(api.slowUsbLink({ usbSpeed: "480", usbVersion: "2.10" }), true)
  assert.strictEqual(api.slowUsbLink({ usbSpeed: "480", usbVersion: "2.00" }), false)
  assert.strictEqual(api.slowUsbLink({ usbSpeed: "5000", usbVersion: "3.20" }), false)
  const rows = api.deviceInfoRows(api.parse(tree([disk({})]))[0], { usbSpeed: "480", usbVersion: "2.10" })
  const connection = rows.find(r => r[0] === "Connection")
  assert.ok(/USB 2 port/.test(connection[1]))
})

test("device info rows say what is known and drop what is not", () => {
  const nvme = api.parse(laptopTree(), true)[2]
  const rows = Object.fromEntries(api.deviceInfoRows(nvme, { pcieSpeed: "8.0 GT/s PCIe", pcieWidth: "4" }))
  assert.strictEqual(rows.Type, "System drive")
  assert.strictEqual(rows.Model, "SAMSUNG MZVLQ512HBLU-00BTW")
  assert.strictEqual(rows.Firmware, "FXM7201Q")
  assert.strictEqual(rows.Connection, "NVMe · PCIe 3.0 ×4")
  assert.strictEqual(rows.Media, "Solid state (NVMe)")
  assert.strictEqual(rows.Partitions, "GPT")
  assert.strictEqual(rows.TRIM, "Supported")
  assert.strictEqual(rows.Size, "477 GB (512,110,190,592 bytes)")
  assert.strictEqual(rows["USB ID"], undefined, "an empty row is dropped, not printed blank")

  const stick = api.parse(laptopTree(), true)[0]
  const stickRows = Object.fromEntries(api.deviceInfoRows(stick, {}))
  assert.strictEqual(stickRows.Media, undefined, "a USB bridge's rotational flag is not repeated as fact")
  assert.strictEqual(stickRows.TRIM, "Not supported")
  assert.strictEqual(stickRows.Partitions, "None — the filesystem fills the whole disk")
})

test("device-chosen strings in info rows cannot carry markup", () => {
  const device = api.parse(tree([disk({ model: "<img src=http://x>", serial: "<b>1</b>" })]))[0]
  for (const [, value] of api.deviceInfoRows(device, { usbId: "<x>:1" })) {
    assert.ok(!/[<>]/.test(value), value)
  }
})

test("volume info rows name the variant, the partition and the mapper", () => {
  const devices = api.parse(laptopTree(), true)
  const stickRows = Object.fromEntries(api.volumeInfoRows(devices[0].volumes[0], false))
  assert.strictEqual(stickRows.Filesystem, "FAT16", "a FAT16 stick is not called FAT32")
  assert.strictEqual(stickRows.Access, "Read-write")
  assert.strictEqual(stickRows["Mounted at"], "/run/media/me/disk")
  const root = Object.fromEntries(api.volumeInfoRows(devices[2].volumes[1], true))
  assert.strictEqual(root.Device, "/dev/nvme0n1p2 → /dev/mapper/root")
  assert.strictEqual(root.Encryption, "LUKS · unlocked")
  assert.strictEqual(root.Access, "Read-only")
  const locked = { encrypted: true, unlocked: false, path: "/dev/sdb1", fsPath: "/dev/sdb1", sizeBytes: 1024 }
  assert.strictEqual(Object.fromEntries(api.volumeInfoRows(locked, false)).Filesystem, "LUKS (locked)")
})

test("exact sizes group their digits instead of going exponential", () => {
  assert.strictEqual(api.groupDigits(124584722432), "124,584,722,432")
  assert.strictEqual(api.exactSize(0), "")
  assert.strictEqual(api.exactSize(2004877312), "1.9 GB (2,004,877,312 bytes)")
})

console.log("\nwiping a whole drive")

function wipeCaps() {
  return { check: {}, repair: {}, format: ["exfat", "vfat", "ntfs", "ext4", "btrfs"] }
}

test("only an unmounted removable drive can be wiped", () => {
  const caps = wipeCaps()
  const devices = api.parse(laptopTree(), true)
  assert.ok(/system mount/.test(api.canFormatDrive(caps, devices[2])))
  assert.ok(/Unmount every volume/.test(api.canFormatDrive(caps, devices[0])))
  const idle = api.parse(tree([disk({ children: [part({})] })]))[0]
  assert.strictEqual(api.canFormatDrive(caps, idle), null)
  assert.ok(/write-protected/.test(api.canFormatDrive(caps, api.parse(tree([disk({ ro: true })]))[0])))
  assert.ok(/udisks has not said/.test(api.canFormatDrive({ format: [] }, idle)))
  const internal = api.parse(tree([{ name: "sdb", path: "/dev/sdb", type: "disk", rm: false, hotplug: false,
                                     tran: "sata", size: 1e12, children: [] }]), true)[0]
  assert.ok(/Only removable/.test(api.canFormatDrive(caps, internal)))
})

test("an unlocked container blocks the wipe until it is locked", () => {
  const device = api.parse(tree([disk({ children: [part({ fstype: "crypto_LUKS", children: [
    { name: "luks-x", path: "/dev/mapper/luks-x", type: "crypt", fstype: "ext4", children: [] }] })] })]))[0]
  assert.ok(/^Lock /.test(api.canFormatDrive(wipeCaps(), device)))
})

test("a wipe plan is checked whole, against the drive it names", () => {
  const caps = wipeCaps()
  const device = api.parse(tree([disk({ children: [part({})] })]))[0]
  const plan = { path: "/dev/sdb", fstype: "exfat", label: "PHOTOS", quick: true }
  assert.deepStrictEqual(api.validateDriveFormat(caps, device, plan), { ok: true, reason: "" })
  assert.ok(/different drive/.test(api.validateDriveFormat(caps, device, Object.assign({}, plan, { path: "/dev/sdc" })).reason))
  assert.ok(/cannot be created/.test(api.validateDriveFormat(caps, device, Object.assign({}, plan, { fstype: "xfs" })).reason))
  assert.ok(/at most 11/.test(api.validateDriveFormat(caps, device, Object.assign({}, plan, { label: "A VERY LONG NAME" })).reason))
  assert.ok(/whether to erase/.test(api.validateDriveFormat(caps, device, Object.assign({}, plan, { quick: "yes" })).reason))
})

test("Windows-readable filesystems get the Microsoft basic data partition type", () => {
  assert.strictEqual(api.partitionTypeFor("exfat"), api.MS_BASIC_DATA_GUID)
  assert.strictEqual(api.partitionTypeFor("ntfs"), api.MS_BASIC_DATA_GUID)
  assert.strictEqual(api.partitionTypeFor("ext4"), api.LINUX_DATA_GUID)
  assert.strictEqual(api.partitionTypeFor("swap"), "")
})

test("the wipe is confirmed by typing the drive's kernel name", () => {
  const device = api.parse(tree([disk({})]))[0]
  assert.strictEqual(api.driveFormatConfirmed(device, "sdb"), true)
  assert.strictEqual(api.driveFormatConfirmed(device, " sdb "), true)
  assert.strictEqual(api.driveFormatConfirmed(device, "sdb1"), false)
  assert.strictEqual(api.driveFormatConfirmed(null, ""), false)
  assert.ok(/Nothing brings it back/.test(api.driveFormatWarning(device)))
})

console.log("\nsmall readings")

test("nearly full follows the setting and refuses silly values", () => {
  const volume = { mounted: true, fssize: 100, fsused: 85 }
  assert.strictEqual(api.nearlyFull(volume, 90), false)
  assert.strictEqual(api.nearlyFull(volume, 80), true)
  assert.strictEqual(api.fullThreshold(5), 0.5, "clamped up to 50%")
  assert.strictEqual(api.fullThreshold("junk"), 0.9)
  assert.strictEqual(api.nearlyFull({ mounted: false, fssize: 100, fsused: 100 }, 50), false)
})

test("unflushed writes are read from Dirty and Writeback only", () => {
  const raw = "==> /sys/block/sda/stat <==\n1 2 3 4 5 6 7 8 0 0 0\nDirty:            2048 kB\nWriteback:         512 kB\n"
  assert.strictEqual(api.parseDirtyBytes(raw), 2560 * 1024)
  assert.deepStrictEqual(Object.keys(api.parseBlockStats(raw)), ["sda"], "meminfo lines do not confuse the stat parser")
})

test("only the optional tools this plugin knows about are recorded", () => {
  assert.deepStrictEqual(api.parseToolList("dua\nomarchy-ntfs-fix\nrm\n"), { "dua": true, "omarchy-ntfs-fix": true })
})

console.log("\ncloud account paths")

const HOME = "/home/me"
function acct(name, folder, mount) {
  return { remoteName: name, type: "drive", folderPath: folder, browseMountPath: mount }
}

test("home-relative paths compare after expansion", () => {
  assert.strictEqual(api.expandHomePath("~/Google Drive/", HOME), "/home/me/Google Drive")
  assert.strictEqual(api.expandHomePath("/home/me//Cloud", HOME), "/home/me/Cloud")
  assert.strictEqual(api.expandHomePath("~", HOME), "/home/me")
})

test("a second account cannot reuse another's browse folder", () => {
  const accounts = [acct("gdrive", "~/Google Drive", "~/Google Drive (Cloud)")]
  const check = api.validateCloudAccount(accounts, acct("gdrive2", "~/Google Drive 2", "/home/me/Google Drive (Cloud)"), HOME)
  assert.strictEqual(check.ok, false)
  assert.ok(/browse folder is already used by 'gdrive'/.test(check.reason), check.reason)
})

test("nesting counts as sharing, and sync and browse folders stay apart", () => {
  const accounts = [acct("gdrive", "~/Google Drive", "~/GD (Cloud)")]
  assert.ok(/sync folder is already used/.test(
    api.validateCloudAccount(accounts, acct("x", "~/Google Drive/Work", "~/X (Cloud)"), HOME).reason))
  assert.ok(/must be separate/.test(
    api.validateCloudAccount([], acct("x", "~/X", "~/X/browse"), HOME).reason))
  assert.ok(/inside your home/.test(api.validateCloudAccount([], acct("x", "~", "~/X (Cloud)"), HOME).reason))
  assert.ok(/inside your home/.test(api.validateCloudAccount([], acct("x", "/mnt/x", "~/X (Cloud)"), HOME).reason))
})

test("names are checked for duplicates and characters, but an account may keep its own", () => {
  const accounts = [acct("gdrive", "~/G", "~/G (Cloud)")]
  assert.ok(/already connected/.test(api.validateCloudAccount(accounts, acct("gdrive", "~/H", "~/H (Cloud)"), HOME).reason))
  assert.ok(/letters, numbers/.test(api.validateCloudAccount([], acct("bad;name", "~/H", "~/H (Cloud)"), HOME).reason))
  assert.strictEqual(api.validateCloudAccount(accounts, accounts[0], HOME, "gdrive").ok, true)
})

test("existing collisions are reported per account", () => {
  const conflicts = api.cloudPathConflicts([
    acct("gdrive", "~/Google Drive", "~/Google Drive (Cloud)"),
    acct("gdrive2", "~/Google Drive 2", "~/Google Drive (Cloud)"),
    acct("dropbox", "~/Dropbox", "~/Dropbox (Cloud)")
  ], HOME)
  assert.deepStrictEqual(Object.keys(conflicts), ["gdrive2"], "only the account that moved in is flagged")
})

test("the tab header counts accounts and the ones needing attention", () => {
  const base = api.defaultCloudStatus("")
  const statuses = {
    a: Object.assign({}, base, { authenticated: true, baseline: true }),
    b: Object.assign({}, base, { authenticated: true, lastResult: "error" }),
    c: Object.assign({}, base, { authenticated: true, syncing: true })
  }
  const accounts = [{ remoteName: "a" }, { remoteName: "b" }, { remoteName: "c" }]
  assert.strictEqual(api.cloudOverview(accounts, statuses, {}, 1), "3 cloud drives · 1 syncing · 1 needs attention · 1 network share")
  assert.strictEqual(api.cloudOverview([], {}, {}, 0), "No cloud drives or network shares")
})

test("an account's own browse mount is not listed again as a network share", () => {
  const shares = [{ mountpoint: "/home/me/Google Drive (Cloud)" }, { mountpoint: "/mnt/nas" }]
  const visible = api.visibleNetworkShares(shares, [acct("gdrive", "~/Google Drive", "~/Google Drive (Cloud)")], HOME)
  assert.deepStrictEqual(visible.map(s => s.mountpoint), ["/mnt/nas"])
})

test("an over-quota mount reports no free space instead of a wrapped number", () => {
  const raw = JSON.stringify({ filesystems: [{ target: "/home/me/OneDrive (Cloud)", source: "onedrive:", fstype: "fuse.rclone",
    options: "ro", size: 5368709120, used: 6549827584, avail: 18446744072528433152 }] })
  const share = api.parseNetworkMounts(raw)[0]
  assert.strictEqual(share.availBytes, 0)
  assert.strictEqual(share.overQuota, true)
  assert.strictEqual(share.availText, "0 B")
})

test("an account's tone says what needs attention", () => {
  const base = api.defaultCloudStatus("g")
  assert.strictEqual(api.cloudTone(Object.assign({}, base, { authenticated: true, syncing: true })), "busy")
  assert.strictEqual(api.cloudTone(Object.assign({}, base, { authenticated: true, lastResult: "error" })), "error")
  assert.strictEqual(api.cloudTone(Object.assign({}, base, { authenticated: true, baseline: true })), "ok")
  assert.strictEqual(api.cloudTone(Object.assign({}, base, { authenticated: true, baseline: true }), "shared path"), "warn")
  assert.strictEqual(api.cloudTone(Object.assign({}, base, { authenticated: true, quotaKnown: true, quotaBytes: 5, usedBytes: 6 })), "warn")
  assert.strictEqual(api.cloudTone(base), "idle", "still checking is not a warning")
  assert.strictEqual(api.cloudUsageFraction({ quotaKnown: true, quotaBytes: 100, usedBytes: 250 }), 1)
})

console.log("\nbackground alerts")

test("a health alert fires when the verdict gets worse, including a first bad reading", () => {
  assert.strictEqual(api.healthWorsened(undefined, "failing"), true)
  assert.strictEqual(api.healthWorsened("healthy", "warning"), true)
  assert.strictEqual(api.healthWorsened("warning", "failing"), true)
  assert.strictEqual(api.healthWorsened("failing", "warning"), false, "getting better is not news")
  assert.strictEqual(api.healthWorsened("warning", "warning"), false, "said once, not every read")
  assert.strictEqual(api.healthWorsened("healthy", "unsupported"), false)
})

function fullDevice(used, extra) {
  return [{ title: "Stick", volumes: [Object.assign({ title: "STICK", mounted: true, uuid: "AB-12", fsPath: "/dev/sdb1",
    mountpoint: "/run/media/me/STICK", fstype: "exfat", fssize: 100, fsused: used, fsavail: 100 - used }, extra || {})] }]
}

test("low space alerts once on crossing, and re-arms only well below the line", () => {
  let step = api.spaceAlerts(fullDevice(91), {}, 90)
  assert.strictEqual(step.alerts.length, 1)
  step = api.spaceAlerts(fullDevice(95), step.alerted, 90)
  assert.strictEqual(step.alerts.length, 0, "still full: no second alert")
  step = api.spaceAlerts(fullDevice(88), step.alerted, 90)
  assert.strictEqual(step.alerts.length, 0)
  assert.ok(step.alerted["uuid:AB-12"], "hovering just under the line stays alerted")
  step = api.spaceAlerts(fullDevice(85), step.alerted, 90)
  assert.deepStrictEqual(step.alerted, {}, "well below re-arms")
  assert.strictEqual(api.spaceAlerts(fullDevice(92), step.alerted, 90).alerts.length, 1)
})

test("images, swap and unmounted volumes never raise a space alert", () => {
  assert.strictEqual(api.spaceAlerts(fullDevice(100, { fstype: "iso9660" }), {}, 90).alerts.length, 0)
  assert.strictEqual(api.spaceAlerts(fullDevice(100, { mounted: false }), {}, 90).alerts.length, 0)
  const alert = api.spaceAlerts(fullDevice(97, { mountpoint: "/" }), {}, 90).alerts[0]
  assert.ok(/^The system drive \(\/\) is 97% full/.test(api.spaceAlertText(alert)), api.spaceAlertText(alert))
})

test("udisks' already-mounted answer is recognised", () => {
  assert.strictEqual(api.isAlreadyMounted("Error mounting /dev/sda1: GDBus.Error:org.freedesktop.UDisks2.Error.AlreadyMounted: Device /dev/sda1 is already mounted at `/run/media/x'."), true)
  assert.strictEqual(api.isAlreadyMounted("Error mounting: wrong fs type"), false)
})

// ------------------------------------------------------------ writing now

const wSys = { name: "nvme0n1", kind: "system", removable: false, isSystem: true, title: "SAMSUNG MZVLQ512", glyph: api.GLYPH_INTERNAL }
const wStick = { name: "sdb", kind: "thumb", removable: true, isSystem: false, title: "SanDisk Ultra", glyph: api.GLYPH_USB }
const wZram = { name: "zram0", kind: "swap", removable: false, isSystem: true, title: "Compressed Swap", glyph: api.GLYPH_INTERNAL }
const MB = 1024 * 1024

test("the system disk writing counts once the write is real", () => {
  const w = api.writingNow([wSys], { nvme0n1: { writeRate: 1.3 * MB } }, { nvme0n1: 2 }, [], {})
  assert.strictEqual(w.kind, "internal")
  assert.strictEqual(w.glyph, api.GLYPH_INTERNAL)
  assert.strictEqual(api.writingText(w), "Writing 1.3 MB/s · SAMSUNG MZVLQ512")
})

test("journald-sized writes and a single busy sample do not", () => {
  assert.strictEqual(api.writingNow([wSys], { nvme0n1: { writeRate: 40 * 1024 } }, { nvme0n1: 5 }, [], {}), null)
  assert.strictEqual(api.writingNow([wSys], { nvme0n1: { writeRate: 8 * MB } }, { nvme0n1: 1 }, [], {}), null)
})

test("swap is never the drive being written", () => {
  assert.strictEqual(api.writingNow([wZram], { zram0: { writeRate: 50 * MB } }, { zram0: 9 }, [], {}), null)
})

test("a removable drive wins over a faster internal one, and says do not remove", () => {
  const w = api.writingNow([wSys, wStick], { nvme0n1: { writeRate: 90 * MB }, sdb: { writeRate: 2 * MB } },
                           { nvme0n1: 3, sdb: 3 }, [], {})
  assert.strictEqual(w.name, "sdb")
  assert.strictEqual(w.glyph, api.GLYPH_USB)
  assert.ok(/— do not remove$/.test(api.writingText(w)), api.writingText(w))
})

test("a syncing cloud account shows with its provider when no drive is writing", () => {
  const accounts = [{ remoteName: "gdrive", type: "drive" }]
  const w = api.writingNow([wSys], {}, {}, accounts, { gdrive: { syncing: true } })
  assert.strictEqual(w.kind, "cloud")
  assert.strictEqual(w.glyph, api.cloudProviderGlyph("drive"))
  assert.strictEqual(api.writingText(w), "Syncing " + api.cloudProviderLabel("drive"))
  assert.strictEqual(api.writingNow([wSys], {}, {}, accounts, { gdrive: { syncing: false } }), null)
})

test("cloudSyncFeed lists files in flight, then what is still to do", () => {
  const st = {
    activeTransfers: [{ name: "Work/big.bin", percentage: 41.6, direction: "down" }],
    plannedChanges: [
      { name: "Work/big.bin", direction: "down", kind: "new" },
      { name: "Work/report.docx", direction: "up", kind: "changed" },
      { name: "Work/old.txt", direction: "up", kind: "deleted" },
      { name: "Work/gone.txt", direction: "down", kind: "deleted" },
      { name: "Work/both.txt", direction: "up", kind: "conflict" }
    ],
    plannedRemaining: 5,
    plannedCounts: { up: 3, down: 2 }
  }
  const feed = api.cloudSyncFeed(st, 6)
  assert.deepStrictEqual(feed.rows.map(r => [r.name, r.icon, r.active]), [
    ["Work/big.bin", "down", true],
    ["Work/report.docx", "up", false],
    ["Work/old.txt", "delete", false],
    ["Work/gone.txt", "delete", false],
    ["Work/both.txt", "conflict", false]
  ])
  assert.strictEqual(feed.rows[0].verb, "Downloading · 42%")
  assert.strictEqual(feed.rows[1].verb, "Changed here · to upload")
  assert.strictEqual(feed.rows[2].verb, "Deleted here · to delete in the cloud")
  assert.strictEqual(feed.rows[3].verb, "Deleted in the cloud · to delete here")
  assert.strictEqual(feed.more, 0)
  assert.strictEqual(feed.summary, "3 to upload · 2 to download")
})

test("cloudSyncFeed counts what does not fit", () => {
  const planned = []
  for (let i = 0; i < 100; i++) planned.push({ name: "f" + i, direction: "up", kind: "new" })
  const feed = api.cloudSyncFeed({ plannedChanges: planned, plannedRemaining: 1234,
                                   activeTransfers: [{ name: "elsewhere.bin", percentage: 5, direction: "up" }] }, 4)
  assert.strictEqual(feed.rows.length, 4)
  assert.strictEqual(feed.rows[0].verb, "Uploading · 5%")
  assert.strictEqual(feed.rows[1].verb, "New here · to upload")
  assert.strictEqual(feed.more, 1234 + 1 - 4)
})

test("cloudSyncFeed is empty for an idle or malformed status", () => {
  assert.deepStrictEqual(api.cloudSyncFeed(null), { rows: [], more: 0, summary: "" })
  assert.deepStrictEqual(api.cloudSyncFeed({ activeTransfers: "x", plannedChanges: [null, {}], plannedCounts: 3 }),
                         { rows: [], more: 2, summary: "" })
})

test("cloudSyncLine names the file in flight, or what the sync is doing", () => {
  assert.strictEqual(api.cloudSyncLine({ activeTransfers: [{ name: "Work/Reports/q3.pdf", percentage: 7, direction: "up" }],
                                         plannedChanges: [{ name: "a", direction: "up", kind: "new" }], plannedRemaining: 1 }),
                     "Uploading q3.pdf · 7% · 1 more")
  assert.strictEqual(api.cloudSyncLine({ phaseText: "Listing both sides · 17,067 items" }), "Listing both sides · 17,067 items")
  assert.strictEqual(api.cloudSyncLine({}), "Syncing now…")
})

test("networkOverview and cloudTabOverview head their own tabs", () => {
  assert.strictEqual(api.networkOverview(0), "No network shares mounted")
  assert.strictEqual(api.networkOverview(1), "1 network share mounted")
  assert.strictEqual(api.networkOverview(3), "3 network shares mounted")
  const accounts = [{ remoteName: "a" }, { remoteName: "b" }]
  assert.strictEqual(api.cloudTabOverview(accounts, { a: { syncing: true, authenticated: true } }, {}, false), "2 cloud drives · 1 syncing")
  assert.strictEqual(api.cloudTabOverview(accounts, {}, {}, true), "Sync paused · 2 cloud drives")
  assert.strictEqual(api.cloudTabOverview([], {}, {}, false), "No cloud drives yet")
  assert.strictEqual(api.cloudTabOverview([], {}, {}, true), "Sync paused")
})

test("cloudUndoOffer passes a real offer and refuses anything else", () => {
  assert.deepStrictEqual(api.cloudUndoOffer({ available: true, text: "Kept Work", ts: 5 }), { available: true, text: "Kept Work", ts: 5 })
  assert.deepStrictEqual(api.cloudUndoOffer({ available: true }), { available: true, text: "Last change", ts: 0 })
  for (const bad of [undefined, null, "x", { available: "yes", text: "t" }, { text: "t" }])
    assert.deepStrictEqual(api.cloudUndoOffer(bad), { available: false, text: "", ts: 0 })
})

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
