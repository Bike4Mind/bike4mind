---
title: World Time
description: Admin tab that shows the current local time, date and UTC offset for a list of cities
sidebar_position: 29
last_reviewed: 2026-12-16
tags: [admin, time, reference, tools]
---

# World Time

The **World time** tab shows the current local time, date and UTC offset for a list of cities. Open it from **Settings > World time** in the admin sidebar. Only full admins can open it; no delegated admin permission grants it.

## Overview

The tab shows a grid of city cards, one per location. The header shows how many cities are on the dashboard.

The city list is held only in the open page. It is not saved: added cities, removed cities and favorites reset to the default locations when you reload or leave the tab.

## Default Locations

Four locations are shown by default:

| City | Country | Time Zone |
|------|---------|-----------|
| Austin | USA | America/Chicago |
| Cebu | Philippines | Asia/Manila |
| Kyiv | Ukraine | Europe/Kiev |
| Louisville | USA | America/New_York |

## City Cards

Each city card shows the following, updated every second:

| Element | Description |
|---------|-------------|
| **City name** | The card title |
| **Country** | The country name |
| **Current time** | Local time in 12-hour format with seconds (e.g., `2:30:45 PM`) |
| **Current date** | Full date in `dddd, MMMM D, YYYY` format |
| **Time of day** | A chip reading Dawn, Morning, Afternoon, Dusk or Night |
| **Sun/Moon icon** | Shown in the time-of-day chip: a sun when the calculated sun position for the city is above the horizon, otherwise a moon |
| **Time zone** | IANA time zone identifier and UTC offset (e.g., `America/Chicago - UTC-06:00`) |

### Time of Day Classification

The chip uses the city's local hour:

| Period | Hours |
|--------|-------|
| Dawn | 5:00 AM to 6:59 AM |
| Morning | 7:00 AM to 11:59 AM |
| Afternoon | 12:00 PM to 4:59 PM |
| Dusk | 5:00 PM to 6:59 PM |
| Night | 7:00 PM to 4:59 AM |

## Managing Locations

### Adding a Location

Click **Add location** to open the **Add location** dialog. It provides:

- A search input that filters cities by name, country, exact two-letter country code, time zone, or common time zone abbreviation (e.g., "PST", "CET", "JST")
- Quick-pick chips that fill the search with a city name: Los Angeles, Austin, Kyiv, Cebu, London, Tokyo, Sydney, Dubai. A chip for a city already on the dashboard (Austin, Kyiv and Cebu by default) finds no results.
- A scrollable list of matching cities from a built-in list of cities

Click a city in the list to add it to the dashboard; the dialog closes. Cities already on the dashboard are left out of the list. When nothing matches, the dialog shows "No results for" your search, with a **Clear search** button.

If you remove every city, the tab shows "No locations yet" with an **Add location** button.

### Removing a Location

Each city card has a close (X) button next to its title. Clicking it removes the city from the dashboard right away.

### Favoriting a Location

Each city card has a star button next to its title. Click it to mark the city as a favorite, and again to unmark it. Favorited cities sort to the start of the grid.

## Time Zone Abbreviation Search

When the whole search text is one of these abbreviations, cities in the mapped zones match:

| Abbreviation | Zone(s) |
|-------------|---------|
| PST / PDT | America/Los_Angeles |
| MST / MDT | America/Denver |
| CST / CDT | America/Chicago |
| EST / EDT | America/New_York |
| HST | Pacific/Honolulu |
| AKST / AKDT | America/Anchorage |
| GMT / BST | Europe/London |
| WET / WEST | Europe/Lisbon, Atlantic/Canary |
| CET / CEST | Europe/Paris, Europe/Berlin, Europe/Madrid, Europe/Vienna, Europe/Stockholm, Europe/Warsaw, Europe/Rome |
| EET / EEST | Europe/Athens, Europe/Kiev, Africa/Cairo |
| MSK | Europe/Moscow |
| AST | Asia/Riyadh, America/Halifax |
| GST | Asia/Dubai |
| IST | Asia/Kolkata |
| PKT | Asia/Karachi |
| BDT | Asia/Dhaka |
| ICT | Asia/Bangkok |
| HKT | Asia/Hong_Kong |
| SGT | Asia/Singapore |
| JST | Asia/Tokyo |
| KST | Asia/Seoul |
| AEST / AEDT | Australia/Sydney |
| NZST / NZDT | Pacific/Auckland |

Only cities in the built-in list can match. No built-in city uses Europe/Lisbon, Atlantic/Canary or America/Halifax, so WET and WEST match no city and AST matches only Riyadh. The search also matches city names, countries and zones that contain the typed text, so an abbreviation can return other cities too (IST also matches Istanbul).

## Best Practices

- Favorite your most-checked locations so they appear first in the grid while the tab stays open.
- Use time zone abbreviation search (e.g., "PST") when you know the zone but not a specific city.

---

## Related Articles

- [Team](./team.md) - Team member management
- [Admin Dashboard Overview](./overview.md) - Navigation and layout
