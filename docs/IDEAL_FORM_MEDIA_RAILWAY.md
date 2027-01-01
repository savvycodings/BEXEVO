# Ideal Form page videos (Railway)

These clips play only in the Ideal Form container on Your Shot VS Ideal Form. They are separate from the pro-library source clips used by Compare, Track Progress, and 3D.

## Storage

- Railway bucket: `xevo-ideal-form`
- Object keys: `ideal-form/{shot}/{view}.mp4` (e.g. `ideal-form/forehand_volley/front.mp4`)
- Shots: `forehand_volley`, `backhand_volley`, `forehand_drive`, `backhand_drive`, `forehand_lob`, `backhand_lob`, `bandeja`, `smash`, `slice_serve`
- Views: `front`, `behind`, `side`, `deg45_right_side_left_camera`, `deg45_right_side_right_camera`, `deg45_left_side_right_camera`, `deg45_left_side_left_camera`
- Public stream: `GET /ideal-form/media/{shot}/{view}`

Local copies stay in `idealFormMEDIA/` and are not committed. The local API streams that folder when it exists.

## Env on BEXEVO

| Variable | Source |
|----------|--------|
| `IDEAL_FORM_S3_ENDPOINT` | `${{xevo-ideal-form.ENDPOINT}}` |
| `IDEAL_FORM_S3_BUCKET` | `${{xevo-ideal-form.BUCKET}}` |
| `IDEAL_FORM_S3_REGION` | `${{xevo-ideal-form.REGION}}` |
| `IDEAL_FORM_S3_ACCESS_KEY_ID` | `${{xevo-ideal-form.ACCESS_KEY_ID}}` |
| `IDEAL_FORM_S3_SECRET_ACCESS_KEY` | `${{xevo-ideal-form.SECRET_ACCESS_KEY}}` |
| `IDEAL_FORM_UPLOAD_SECRET` | Shared secret for `POST /ideal-form/media/upload` |
