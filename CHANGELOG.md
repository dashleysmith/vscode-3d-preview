# Change Log

All notable changes to the "vscode-3dpreview" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## v0.2.6-scadkit.19

- Measurements show with "Mesh" turned off too (points or wireframe only), placed as with the mesh shown.
## v0.2.6-scadkit.18

- Measurement detail 4 and 5 now differ from 3 when zoomed in: the zoom used to cap every setting at the same detail. Settings up to 3 are unchanged; 4 and 5 reach further (to 6 and 7) when zoomed in, with looser rules (lower weights, more rows, angles and callouts) and chamfers and bevels measured with their own positions, and angle marks when seen face-on, once wide enough on screen (40 px at 6, 20 px at 7).
## v0.2.6-scadkit.17

- Projection is two buttons (Perspective, Orthographic) instead of a drop-down; the one in use is highlighted.
## v0.2.6-scadkit.16

- The model is only analysed for measurements once Show measurements is turned on (and again after the file changes, only while they're shown), so viewing without measurements costs nothing extra.
## v0.2.6-scadkit.15

- Control panel rearranged: a "Camera" folder (was "Camera views") holds Camera controls, Projection and the view buttons; a "Measurements" folder holds Show measurements, Measurement detail and Measurement color.
- View buttons only turn the camera to that view; zoom and pan are kept.
- New "Reset Zoom" button (under Back): frames the whole part again, keeping the direction.
## v0.2.6-scadkit.14

- Tilted frames also use faces square to their other tilted axis (the top of a leaning lip), so a lip's height reads seat to top (6), not seat to the start of its chamfer.
- The X/Y/Z rows leave out a tilted piece's corner only when its tilted frame measured both of its coordinates (a lone lip height no longer removes every corner at seat level).
## v0.2.6-scadkit.13

- Tilted pieces are measured in their own frame again, square to their faces: the thickness of a leaning lip or plate and the gap between them, as one chain run across the open space between them (the lowest-cost spot with short extension lines), and lengths along them. A tilted frame draws its chain or nothing (its overall alone says little); the X/Y/Z rows then leave out the corners it measured. A slant length the tilted rows already give is not repeated; slant lengths are placed after the rows.
- Zoomed in: only features with some part on screen are measured, and rows sit where both chain ends are on screen (a tilted frame's box around the view is larger than the view). Labels off screen shed their row. A slant length whose far end is off screen is left out.
- Positions merge by on-screen distance (6 px), at most 1.2% of the part as before, so close features (a 12.07 slot inside a 14 channel) come apart when zoomed in. Merged positions keep the edge of a face square to the axis, else the heavier, else the outer one, so mirror images merge alike.
- Chamfers: an edge counts as a real position along an axis when a face square to that axis meets it. The other edge of a chamfer or bevel (its step) snaps to the real position beside it and counts less, so chamfers no longer add 1 mm steps or weaken the outline (on a part chamfered all round, the walls had been weighted as chamfers). Chamfers and bevels get no angle arc or slant length.
- Flat faces square to an axis count as positions when seen edge-on even where no straight edge outlines them (the side of a curved rib).
- An in-view end of the part's outline is always kept as a chain end when zoomed in.
- Labels that fit their segment slide along it to clear an earlier label before a position is dropped; angle labels try further out.
## v0.2.6-scadkit.12

- Zoom adds detail: the detail used is the slider plus a zoom boost (each doubling of the part on screen adds one step, up to the most detail), so zooming in on a small piece shows what detail 5 shows, and zooming out sheds detail. The slider and the zoom are separate scales; neither leaves any kind of detail out for good.
- Slanted faces get their angle and true length (an aligned measurement beside the edge) once they are large enough on screen, so smaller slanted faces appear as you zoom in. Curved surfaces' facets are not treated as slanted faces. Tilted-frame rows are replaced by these aligned lengths; tilted frames keep their Ø/R callouts.
- Measurements that would obscure each other are left out at every detail level: when a label would sit on another label, or a line would run through one, the weakest position next to it goes (positions of equal weight in its band go together, so a regular pattern or mirror pair stays whole), then the row. Labels too short for their segment try either side, then beyond either end, before anything is dropped. Angles and slant lengths give way to rows; R leaders that cross the part or other measurements are dropped at any detail (detail 5 only allows longer leaders). Detail 5 now only keeps rows whose labels sit on the part.
- Measurements seen full on come first: rows and angle arcs are placed in order of how square-on to the camera they are, so the more foreshortened ones give way.
- Chamfers and bevels count for less: an edge beside a slanted flat face narrower than 8% of the part (a chamfer, bevel or facet strip) weighs as little as a tenth of a main edge, so the main sizes of each piece come first and chamfers appear as you zoom in. Narrow faces square to the axes (wall rims) keep full weight.
- Chain bands are fitted to the spacing on their own, then the strongest are kept.
- Hole and radius callouts are ranked per view and zoom.
## v0.2.6-scadkit.11

- Renamed "dimensions" to "measurements" throughout. Settings: `3dpreview.showDimensions` → `3dpreview.showMeasurements`, `3dpreview.dimensionColor` → `3dpreview.measurementColor`, `3dpreview.dimensionDetail` → `3dpreview.measurementDetail` (the old names are no longer read). Control panel: Measurements, Measurement detail (now above the colour), Measurement color.
- Detail follows the zoom. Only features inside the view are measured: when zoomed in on part of the model, each axis measures the features in view (the outermost ones become the ends) instead of the off-screen outline, and the rows run along the edge of the view. The weight a position needs scales with how much of the part is in view, so zooming in brings out finer features and zooming out keeps the main ones. Ø/R callouts and angle arcs also need to be in view.
- Positions in a chain keep a minimum on-screen spacing (10 px at default detail). When a band's positions are too close, the weaker of the closest pair goes; equal positions go together, so a regular pattern (a row of slots) stays whole or is left out as a whole instead of being thinned at random.
- Mirror-image matching only pairs features of the same kind (holes with holes, edges with edges).
## v0.2.6-scadkit.10

- Angles in any view: each major slanted face gets an arc drawn in 3D at its foot, from the nearest axis-aligned plane up to the face (e.g. 25° for a back leaning off vertical), so angles also show in iso and other oblique views, and for compound tilts. Shown while the camera is within 80° of square-on to the arc, if the face is not hidden. Replaces the edge-on-only angle marks and the marks on slanted dimension rows.
- Dimension detail (`3dpreview.dimensionDetail`, 1-5, default 3; "Dimension detail" slider in the control panel): how many positions, angles, Ø/R callouts and chain rows are drawn, how far round chains stay at oblique views, and how strictly overlapping dimensions are dropped. 5 drops nothing.
- Features in different parts of the model no longer share one chain: positions are grouped into bands by where they sit across the axis (e.g. a row of holes and a row of slots), and each band gets its own chain row, nearest the part first (up to 2 rows at default detail). Close positions only merge within a band.
- Symmetric features are treated alike: a position and its mirror image about the middle of the part share the larger weight, so both or neither are dimensioned.
- Orthographic views: the grid fades out as the camera turns edge-on to it (gone within 5°, full from 30°), so it no longer draws a band of lines across the model in front and side views.
## v0.2.6-scadkit.9

- Angle dimensions: large flat slanted faces seen edge-on in a front/side/top view get an angle mark at their foot, against the nearest axis (e.g. 30° for a ramp, 20° for a face leaning 20° off vertical). Faces shorter than 10% of the part (small chamfers) and faces hidden from the view are left out; parallel faces (both sides of a leaning plate) are marked once; at most 4 per view, shown within 25° of face-on.
- Slanted (auxiliary) rows now measure only the slanted faces themselves: the true length along each face and the thickness between parallel slanted faces. Near-parallel slanted rows (within 10°) are drawn once.
- Less clutter at an angle: chain dimensions show only within 20° of face-on (auxiliary: 10°); further round, only the overall sizes remain.
- Dimensions that would make the view hard to read are shed: a row whose text would sit on the part falls back to the overall size, then is dropped. Slanted rows also try the other side of the part, and are dropped when their lines run across the part or across X/Y/Z rows, write over other labels, or need extension lines longer than a quarter of the view. Radius callouts whose leader runs back across the part, is very long or ends off-screen are dropped; hole callouts always stay.
## v0.2.6-scadkit.8

- No cap on how many positions an axis gets: every position with enough weight is dimensioned, so a row of slots, ribs or holes shows in full (previously at most 4 per axis, and chains over 14 positions fell back to the overall size). Each edge adds a fixed weight to its position on top of its length, so several edges lining up in one plane count strongly.

## v0.2.6-scadkit.7

- Less clutter: dimension positions are graded by how much they matter (length of the visible edges there, holes) and only the strongest are dimensioned: the bounding box plus up to 4 interior positions per X/Y/Z axis, and up to 3 positions per tilted axis. Positions closer than 3% of the span to an already picked one are skipped.
- Ø/R callouts are limited to the 3 most common hole sizes and 2 radii; radii under 3% of the part size are left out.

## v0.2.6-scadkit.6

- Tilted geometry: planes at an angle (with at least 2% of the surface) get an auxiliary frame aligned to them, so slanted features get aligned dimensions (true lengths along and across the slant) and an angle mark against the nearest X/Y/Z axis, e.g. 25°. These show within 20° of looking along or square-on to the tilted frame. Holes and radii on tilted faces are found too.
- Feature positions closer than 1.2% of the part size merge (chamfer edges and slivers no longer make 1 / 62 / 1 chains); bounding-box ends are kept.

## v0.2.6-scadkit.5

- Remove the keyboard shortcuts (views, projection, dimensions).
- Control panel: Dimensions and Dimension color follow Wireframe color, Projection follows Up axis, and a "Camera views" folder holds the view buttons in a cube-net grid (top / left front right back / bottom, plus iso).

## v0.2.6-scadkit.4

- Remove the point-to-point measure tool (and the `measureUnit`, `measureSnap` and `showSize` settings); blueprint dimensions replace it.
- Alt can be pressed in the middle of a rotate-drag to start snapping to axis views (previously only Alt held from the start worked).
- Perspective: dimension offsets are laid out in model units in the drawing plane, so extension and dimension lines stay aligned instead of drifting apart.

## v0.2.6-scadkit.3

- Dimensions no longer need an exact axis view: each axis view is drawn until it is nearly edge-on (full up to 50° off its axis, gone at 68°), so oblique and iso views show two or three at once. Each axis is dimensioned once, by the most face-on view, in the bounding-box face nearest the camera. Ø/R callouts appear within 25° of face-on.
- Alt + left drag snaps the camera to the nearest axis view (keeps zoom and target).
- Hot reload works: the extension watches the file's folder with Node (VS Code's watcher skipped excluded folders such as `build/`), and the viewer swaps in the new mesh without resetting the camera. The viewer previously ignored the reload message.

## v0.2.6-scadkit.2

- Blueprint-style dimensions (`3dpreview.showDimensions`, key `D`). Shown while the camera looks along a coordinate axis (within 10°, fading out from 4°): overall size, chain dimensions between visible features (axis-aligned sharp edges, hole centres, edge-on cylinders), hole diameters (`4× Ø3.2`) and fillet radii (`4× R2`). Features hidden behind other geometry from that direction are left out, using a depth render of the mesh. Values are in file units and file coordinates. Colour: `3dpreview.dimensionColor`.
- Orthographic projection (`3dpreview.projection`, key `5`) and standard views: front `1`, right `3`, top `7`, iso `0` (Shift for back/left/bottom), also as buttons in the "View & Dimensions" panel. With `upAxis` `+Z` they match OpenSCAD's views. `3dpreview.initialView` picks the view on open.
- The point-to-point measure panel now starts collapsed.

## v0.2.6-scadkit.1

- Point-to-point measure tool with vertex snapping, and a bounding-box size readout.

## v0.2.6

- Add the `3dpreview.upAxis` setting and GUI dropdown to choose which axis of the file points up (+X, -X, +Y, -Y, +Z, -Z). The model is rotated in place, the axes helper follows the file's coordinate system and the grid stays on the world floor ([#14](https://github.com/tatsy/vscode-3d-preview/issues/14)).

## v0.2.5

- Restore free rotation with `TrackballControls` and add the `3dpreview.cameraControls` setting to switch between trackball and orbit controls ([#12](https://github.com/tatsy/vscode-3d-preview/issues/12)).
- Add the `3dpreview.pointSizeAttenuation` setting and GUI toggle to keep points at a fixed on-screen size ([#4](https://github.com/tatsy/vscode-3d-preview/issues/4)).
- Add a directional light that follows the camera, with the `3dpreview.lightIntensity` setting and GUI slider ([#13](https://github.com/tatsy/vscode-3d-preview/issues/13)).
- Support smooth shading. Meshes are now smooth-shaded by default; the `3dpreview.flatShading` setting and GUI toggle restore the previous flat look. OBJ meshes have their duplicated vertices welded so that smooth normals can be computed (STL files stay flat because the format carries no connectivity).
- Register the window resize handler so the canvas follows the editor size.
- Migrate linting to ESLint 9 flat config (`eslint.config.mjs`) and drop the unused `tslint` dependency.

## v0.2.2

- Default point size support ([#7](https://github.com/tatsy/vscode-3d-preview/issues/7))
- Revise JS codes to follow ES6.
- Performance tuning.

## v0.2.1

- Add a new option to close control panel by default.

## v0.2.0

- FPS display.
- Automatic point size.
- Automatic positioning of gird/axis helpers.
- Automatic check whether `*.ply`, `*.obj`, and `*.off` files represent a mesh or a point cloud.
- Wireframe color change support.

## v0.1.0

- Initial release
