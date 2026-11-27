import unittest
from pathlib import Path
import sys

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import Settings
from app.main import validate_youtube_url
from app.youtube import YoutubeService


class YoutubeValidationTests(unittest.TestCase):
    def test_accepts_youtube_urls(self) -> None:
        url = "https://www.youtube.com/watch?v=abc"
        self.assertEqual(validate_youtube_url(url), url)
        self.assertEqual(
            validate_youtube_url("https://youtu.be/abc"),
            "https://youtu.be/abc",
        )

    def test_rejects_non_youtube_urls(self) -> None:
        with self.assertRaises(HTTPException) as context:
            validate_youtube_url("https://example.com/video")
        self.assertEqual(context.exception.status_code, 400)
        self.assertEqual(context.exception.detail["code"], "invalid_youtube_url")


class StreamSelectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.service = YoutubeService(Settings())

    def test_selects_audio_only_for_mp3(self) -> None:
        streams = self.service._select_streams(
            {
                "formats": [
                    {
                        "format_id": "18",
                        "ext": "mp4",
                        "acodec": "mp4a",
                        "vcodec": "avc1",
                        "tbr": 300,
                        "url": "https://rr1.googlevideo.com/video",
                    },
                    {
                        "format_id": "140",
                        "ext": "m4a",
                        "acodec": "mp4a",
                        "vcodec": "none",
                        "abr": 128,
                        "url": "https://rr1.googlevideo.com/audio",
                    },
                ]
            },
            "mp3_128",
        )
        self.assertEqual(len(streams), 1)
        self.assertEqual(streams[0].kind, "audio")
        self.assertEqual(streams[0].format_id, "140")

    def test_selects_split_video_and_audio_for_mp4(self) -> None:
        streams = self.service._select_streams(
            {
                "formats": [
                    {
                        "format_id": "137",
                        "ext": "mp4",
                        "acodec": "none",
                        "vcodec": "avc1",
                        "height": 1080,
                        "tbr": 2500,
                        "url": "https://rr1.googlevideo.com/video",
                    },
                    {
                        "format_id": "140",
                        "ext": "m4a",
                        "acodec": "mp4a",
                        "vcodec": "none",
                        "abr": 128,
                        "url": "https://rr1.googlevideo.com/audio",
                    },
                ]
            },
            "mp4_1080p",
        )
        self.assertEqual([stream.kind for stream in streams], ["video", "audio"])

    def test_falls_back_to_progressive_video(self) -> None:
        streams = self.service._select_streams(
            {
                "formats": [
                    {
                        "format_id": "18",
                        "ext": "mp4",
                        "acodec": "mp4a",
                        "vcodec": "avc1",
                        "height": 360,
                        "tbr": 300,
                        "url": "https://rr1.googlevideo.com/video",
                    }
                ]
            },
            "mp4_720p",
        )
        self.assertEqual(len(streams), 1)
        self.assertEqual(streams[0].format_id, "18")

    def test_raises_when_no_formats_exist(self) -> None:
        with self.assertRaises(ValueError):
            self.service._select_streams({"formats": []}, "mp3_128")


if __name__ == "__main__":
    unittest.main()


class PlaylistIdTests(unittest.TestCase):
    def test_extracts_list_param(self) -> None:
        from app.youtube import extract_playlist_id

        self.assertEqual(extract_playlist_id("https://www.youtube.com/playlist?list=PLabc123"), "PLabc123")
        self.assertEqual(extract_playlist_id("https://www.youtube.com/watch?v=xyz&list=PLdef&index=3"), "PLdef")
        self.assertIsNone(extract_playlist_id("https://www.youtube.com/watch?v=xyz"))


class PlaylistServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_filters_unavailable_and_duplicates(self) -> None:
        from unittest.mock import patch

        fake_info = {
            "id": "PLx",
            "title": "My list",
            "uploader": "Chan",
            "entries": [
                {"id": "a1", "title": "Song A", "url": "https://www.youtube.com/watch?v=a1&list=PLx"},
                {"id": "b2", "title": "[Private video]"},
                {"id": "a1", "title": "Song A dup"},
                {"id": "c3", "title": "Song C", "duration": 120},
                {"id": "d4", "title": None, "duration": None},
                {"id": "e5", "title": "Members only", "availability": "subscriber_only"},
                None,
            ],
        }

        class FakeYDL:
            def __init__(self, opts):
                self.opts = opts

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, target, download=False):
                assert target == "https://www.youtube.com/playlist?list=PLx"
                assert self.opts["noplaylist"] is False
                return fake_info

        service = YoutubeService(Settings())
        with patch("app.youtube.YoutubeDL", FakeYDL):
            result = await service.playlist("https://www.youtube.com/watch?v=a1&list=PLx")

        self.assertEqual(result.title, "My list")
        self.assertEqual([e.id for e in result.entries], ["a1", "c3"])
        self.assertEqual(result.entries[0].url, "https://www.youtube.com/watch?v=a1")
        self.assertEqual(result.skipped, 4)
        self.assertFalse(result.truncated)

    async def _playlist_with(self, fake_info, max_items):
        from unittest.mock import patch

        class FakeYDL:
            def __init__(self, opts):
                self.opts = opts

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, target, download=False):
                end = self.opts["playlistend"]
                return {**fake_info, "entries": fake_info["entries"][:end]}

        settings = Settings()
        settings.playlist_max_items = max_items
        with patch("app.youtube.YoutubeDL", FakeYDL):
            return await YoutubeService(settings).playlist("https://www.youtube.com/playlist?list=PLbig")

    async def test_reports_truncation_with_youtube_total(self) -> None:
        entries = [{"id": f"v{i:03d}", "title": f"Song {i}"} for i in range(5)]
        result = await self._playlist_with({"id": "PLbig", "playlist_count": 412, "entries": entries}, 3)
        self.assertEqual(len(result.entries), 3)
        self.assertTrue(result.truncated)
        self.assertEqual(result.total_available, 412)

    async def test_full_page_without_total_counts_as_truncated(self) -> None:
        entries = [{"id": f"v{i:03d}", "title": f"Song {i}"} for i in range(5)]
        result = await self._playlist_with({"id": "PLbig", "entries": entries}, 3)
        self.assertTrue(result.truncated)
        self.assertIsNone(result.total_available)

    async def test_small_playlist_is_not_truncated(self) -> None:
        entries = [{"id": f"v{i:03d}", "title": f"Song {i}"} for i in range(2)]
        result = await self._playlist_with({"id": "PLbig", "playlist_count": 2, "entries": entries}, 3)
        self.assertFalse(result.truncated)
        self.assertEqual(result.total_available, 2)


class FriendlyErrorTests(unittest.TestCase):
    def map(self, raw: str):
        from app.main import handle_ytdlp_error

        exc = handle_ytdlp_error(Exception(raw))
        return exc.status_code, exc.detail["code"], exc.detail["message"]

    def test_unknown_playlist_is_404_in_vietnamese(self) -> None:
        status, code, message = self.map(
            "ERROR: [youtube:tab] PLxxxx: Unable to download API page: HTTP Error 400: Bad Request"
        )
        self.assertEqual((status, code), (404, "playlist_not_found"))
        self.assertNotIn("HTTP Error", message)

    def test_private_and_unavailable_videos(self) -> None:
        self.assertEqual(self.map("ERROR: [youtube] abc: Private video. Sign in")[1], "video_private")
        self.assertEqual(self.map("ERROR: [youtube] abc: Video unavailable")[1], "video_unavailable")
        self.assertEqual(self.map("ERROR: [youtube] abc: This video is unavailable")[1], "video_unavailable")

    def test_unknown_error_keeps_detail_in_hint(self) -> None:
        from app.main import handle_ytdlp_error

        exc = handle_ytdlp_error(Exception("weird failure 123"))
        self.assertEqual(exc.status_code, 502)
        self.assertIn("weird failure 123", exc.detail["hint"])


def _fmt(format_id, ext, acodec, abr, **extra):
    return {"format_id": format_id, "ext": ext, "acodec": acodec, "vcodec": "none", "abr": abr,
            "url": f"https://rr1.googlevideo.com/{format_id}", **extra}


class BestAudioSelectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.service = YoutubeService(Settings())

    def pick(self, formats):
        return self.service._select_streams({"formats": formats}, "best_audio")[0]

    def test_prefers_opus_even_when_aac_reports_a_higher_bitrate(self) -> None:
        part = self.pick([_fmt("140", "m4a", "mp4a.40.2", 129.5), _fmt("251", "webm", "opus", 122.0, asr=48000)])
        self.assertEqual(part.format_id, "251")
        self.assertEqual(part.acodec, "opus")
        self.assertEqual(part.abr, 122.0)
        self.assertEqual(part.asr, 48000)

    def test_skips_dynamic_range_compressed_variants(self) -> None:
        part = self.pick([_fmt("251-drc", "webm", "opus", 140.0), _fmt("251", "webm", "opus", 130.0)])
        self.assertEqual(part.format_id, "251")

    def test_best_aac_picks_aac_even_when_opus_is_better(self) -> None:
        part = self.service._select_streams(
            {"formats": [_fmt("251", "webm", "opus", 160.0), _fmt("140-drc", "m4a", "mp4a.40.2", 130.0),
                         _fmt("140", "m4a", "mp4a.40.2", 129.5), _fmt("139", "m4a", "mp4a.40.5", 48.0)]},
            "best_aac",
        )[0]
        self.assertEqual(part.format_id, "140")

    def test_best_aac_without_aac_falls_back_to_best_audio(self) -> None:
        part = self.service._select_streams({"formats": [_fmt("251", "webm", "opus", 160.0)]}, "best_aac")[0]
        self.assertEqual(part.format_id, "251")

    def test_falls_back_to_best_aac_without_opus(self) -> None:
        part = self.pick([_fmt("139", "m4a", "mp4a.40.5", 48.0), _fmt("140", "m4a", "mp4a.40.2", 129.5)])
        self.assertEqual(part.format_id, "140")


class StreamErrorMessageTests(unittest.TestCase):
    def test_no_formats_message_is_for_end_users(self) -> None:
        service = YoutubeService(Settings())
        with self.assertRaises(ValueError) as context:
            service._select_streams({"formats": []}, "mp3_128")
        self.assertNotIn("player client", str(context.exception))
        self.assertIn("bị xóa", str(context.exception))


class RealErrorReasonTests(unittest.TestCase):
    def test_empty_result_is_retried_without_ignoring_the_error(self) -> None:
        from unittest.mock import patch
        from yt_dlp.utils import DownloadError

        calls = []

        class FakeYDL:
            def __init__(self, opts):
                self.opts = opts

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, url, download=False):
                calls.append(self.opts["ignore_no_formats_error"])
                if self.opts["ignore_no_formats_error"]:
                    return {"id": "x", "title": "youtube video #x", "formats": []}
                raise DownloadError("ERROR: [youtube] x: Private video. Sign in if you've been granted access")

        service = YoutubeService(Settings())
        with patch("app.youtube.YoutubeDL", FakeYDL):
            with self.assertRaises(DownloadError) as context:
                service._extract_info("https://www.youtube.com/watch?v=x")
        self.assertEqual(calls, [True, False])

        from app.main import handle_ytdlp_error
        self.assertEqual(handle_ytdlp_error(context.exception).detail["code"], "video_private")

    def test_videos_with_formats_are_extracted_once(self) -> None:
        from unittest.mock import patch

        calls = []

        class FakeYDL:
            def __init__(self, opts):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, url, download=False):
                calls.append(1)
                return {"id": "x", "formats": [{"format_id": "140"}]}

        with patch("app.youtube.YoutubeDL", FakeYDL):
            YoutubeService(Settings())._extract_info("https://www.youtube.com/watch?v=x")
        self.assertEqual(len(calls), 1)
