use std::sync::{Arc, Mutex};

/// An in-memory cart shared by every request.
#[derive(Clone, Default)]
pub struct Cart {
    items: Arc<Mutex<Vec<String>>>,
}

impl Cart {
    /// Stores an item and returns the new item count.
    pub fn add(&self, item: String) -> usize {
        let mut items = self.items.lock().unwrap();
        items.push(item);
        items.len()
    }
}
