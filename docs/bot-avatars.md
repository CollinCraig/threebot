# Bot avatars: shapes, colours and drawn avatars

How a Bot changes its own look in `.bot/bot.json`: a named colour or hex colour, a built-in object avatar with a material, or its own drawing as an `avatarDefinition`.

A Bot's `AGENTS.md` lists the colour names and object avatar ids this Threebot version knows, and points here for the drawing format. Ask a Bot to "look like a fox" or "be a teal rocket" and it edits its own profile; the app picks the change up within a few seconds.

## The fields

All in the Bot's profile, `.bot/bot.json`:

- **`color`**: a named colour (`black`, `white`, `brown`, `red`, `orange`, `amber`, `green`, `teal`, `blue`, `purple`, `pink`, `gray`, `yellow`, `cyan`, `violet`, `magenta`), or any hex colour as `"#rrggbb"` (like `"#3fa7d6"`).
- **`shape`**: a basic shape (`sphere`, `blob`, `squircle`, `sparkle`, `clover`, `flower`, `pebble`, `egg`, `wedge`, `hexagon`, `cloud`, `star`, `heart`, `drop`), or `object:<id>` for an object avatar.
- **`material`**, for an object avatar: `"flat"` (the default), `"fluffy"` or `"glass"`.
- **`avatarDefinition`**: a drawn avatar, only together with `shape` set to `object:<its id>` (see below).

## Object avatars

Set `shape` to `object:<id>` with one of the built-in ids (for example `object:rocket`, `object:cat` or `object:witch-hat`). The full list for the running version is in the Bot's `AGENTS.md`, under Identity.

## Drawing an avatar

For anything the built-in objects don't cover, the Bot draws its own. Set `shape` to `object:<unique-id>` and add an `avatarDefinition` with exactly these fields:

```json
{
  "shape": "object:fox",
  "avatarDefinition": {
    "version": 1,
    "id": "fox",
    "name": "Fox",
    "body": { "path": "M... Z" },
    "eyes": { "x": 50, "y": 46, "spacing": 15, "scale": 1 }
  }
}
```

Rules for the definition (the same ones the avatar editor gives a model when you ask it to draw):

- **`id`** matches the part after `object:` in `shape`, and is unique to this drawing.
- **`body.path`** is one soft, chunky silhouette in a 0 0 100 100 box, kept within 8..92 and wound clockwise.
- Use only the commands M L H V C S Q T A Z, and keep the path under 1500 characters.
- Put the eyes on the biggest part, with about 36 by 25 units of solid fill around them. In `eyes`, `x` and `y` are the point midway between the eyes, `spacing` the distance between them, and `scale` their size (1 is normal).
- **No other fields.** Anything else fails validation.

A definition that fails validation isn't stored or drawn: the Bot shows the plain ball instead. If a drawn avatar doesn't appear, fix the path (most often a point outside 8..92, an unsupported command, or a path over the length limit) and save again.
