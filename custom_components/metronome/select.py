"""Meter and count-in controls."""

from homeassistant.components.select import SelectEntity

from .const import SIGNATURES
from .entity import MetronomeEntity


async def async_setup_entry(hass, entry, async_add_entities):
    async_add_entities(
        [
            MetronomeSelect(entry.runtime_data, "signature", list(SIGNATURES)),
            # The options are the stored states (used by automations), so they stay as they are.
            MetronomeSelect(entry.runtime_data, "count_in", ["Off", "1 bar", "2 bars"]),
        ]
    )


class MetronomeSelect(MetronomeEntity, SelectEntity):
    def __init__(self, coordinator, key, options):
        super().__init__(coordinator, key)
        self._attr_options = options

    @property
    def current_option(self):
        value = self.settings[self.key]
        return self.options[value] if self.key == "count_in" else value

    async def async_select_option(self, option):
        self.coordinator.configure(
            {self.key: self.options.index(option) if self.key == "count_in" else option}
        )
