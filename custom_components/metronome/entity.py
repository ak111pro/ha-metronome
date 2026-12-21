"""Shared entity identity and state subscriptions."""

from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.entity import Entity

from .const import DOMAIN, VERSION


class MetronomeEntity(Entity):
    _attr_should_poll = False
    _attr_has_entity_name = True

    def __init__(self, coordinator, key):
        self.coordinator = coordinator
        self.key = key
        # Names and icons come from translations/en.json / icons.json via the translation key;
        # the unique id (and so existing entity ids) is unchanged.
        self._attr_unique_id = f"{coordinator.entry.entry_id}_{key}"
        self._attr_translation_key = key
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, coordinator.entry.entry_id)},
            entry_type=DeviceEntryType.SERVICE,
            name=coordinator.entry.title,
            manufacturer="Metronome",
            model="Current-device metronome",
            sw_version=VERSION,
        )

    async def async_added_to_hass(self):
        await super().async_added_to_hass()
        self.async_on_remove(self.coordinator.listen(self.async_write_ha_state))

    @property
    def settings(self):
        return self.coordinator.model.settings
