#pragma once

// Copy this file to config.h and replace every placeholder.
#define WIFI_SSID "YOUR_PHONE_HOTSPOT"
#define WIFI_PASSWORD "YOUR_HOTSPOT_PASSWORD"
#define WORKER_HOST "your-worker.your-account.workers.dev"
#define DEVICE_TOKEN "replace-with-the-DEVICE_TOKEN-worker-secret"
#define DEVICE_ID "gate-1"
#define TEAM_ID "T01"

// Fixed start/finish gate defaults. Match these to your board and sensor.
#define SENSOR_PIN 4
#define SENSOR_ACTIVE_LEVEL LOW
#define MIN_LAP_MS 1000UL

// Typical ESP32-C3 SuperMini onboard LED is GPIO8 active LOW. Verify your
// board; set LED_PIN to -1 to disable it.
#define LED_PIN 8
#define LED_ACTIVE_LEVEL LOW

// Paste the trusted ROOT CA certificate PEM for WORKER_HOST as a C string.
// Example formatting:
// #define TLS_ROOT_CA "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
// Leave empty until configured: firmware refuses to open an unverified WSS.
#define TLS_ROOT_CA ""
